package com.delminiusapps.tillfailure.assignments

import com.delminiusapps.tillfailure.exercises.CustomExerciseProtocol
import com.delminiusapps.tillfailure.invitations.commandDigest
import com.delminiusapps.tillfailure.programs.*
import kotlinx.serialization.json.*
import kotlin.time.Duration
import kotlin.time.Duration.Companion.milliseconds

/** Shared transient assembly for both native adapters. Never persists content or authority. */
class PlanPackets(private val client:String,private val workspace:String,private val assignment:String) {
    private val json=AssignmentContract.json
    private val base="users/$client/workspaces/$workspace/assignedPrograms/$assignment"
    private var docs=linkedMapOf<String,JsonObject>()
    private var slots=listOf<Pair<String,String>>()
    private var binding:JsonObject?=null
    private var header:AssignmentHeader?=null
    private var next=0
    private var total=0
    private var lastServer=-1L
    private var lastReceived=Duration.ZERO
    private var expiry=Duration.INFINITE
    private var closed=false
    val metadataHash:String? get()=binding?.get("metadataHash")?.jsonPrimitive?.content
    val nextIndex:Int get()=next
    val totalPackets:Int get()=total
    fun deny(){closed=true;docs.clear();slots=emptyList();binding=null;header=null;expiry=Duration.ZERO}
    private fun JsonObject.text(key:String)=getValue(key).jsonPrimitive.let{require(it.isString);it.content}
    private fun JsonObject.number(key:String)=getValue(key).jsonPrimitive.let{require(!it.isString && it.longOrNull!=null);it.long}
    private fun JsonObject.ids(key:String)=getValue(key).jsonArray.map{p->p.jsonPrimitive.let{require(it.isString && CustomExerciseProtocol.validId(it.content));it.content}}.also{require(it.distinct()==it)}
    // The reviewed server hash uses localeCompare on the fixed ASCII metadata keys.
    // In particular, scheduledInstantMillis comes before schedulePolicyVersion.
    private fun metadataCanonical(value: JsonElement): String = when (value) {
        is JsonObject -> value.keys.sortedBy { it.lowercase() }.joinToString(",", "{", "}") { key ->
            JsonPrimitive(key).toString() + ":" + metadataCanonical(value.getValue(key))
        }
        is JsonArray -> value.joinToString(",", "[", "]", transform = ::metadataCanonical)
        else -> value.toString()
    }
    private fun bounded(path:String,value:JsonObject){require(value.toString().encodeToByteArray().size<=if("/exercises/" in path)24576 else if(path.endsWith("snapshots/content") || path.endsWith("manifests/download"))8192 else 4096)}
    private fun metadata(m:JsonObject):JsonObject {
        require(m.keys==setOf("header","inventory","snapshot","workouts","plans"))
        val h=m.getValue("header").jsonObject;val model=AssignmentReads.header(h,client,workspace,assignment);header=model
        val policy=model.schedulePolicyVersion?:1
        val identity=setOf("schemaVersion","workspaceId","clientId","assignmentId","snapshotId")+(if(policy==2)setOf("schedulePolicyVersion") else emptySet())
        fun tuple(v:JsonObject)=identity.all{v[it]==h[it]}
        val s=m.getValue("snapshot").jsonObject
        val provenance=setOf("sourceTemplateId","sourceVersionId","sourceVersionNumber","sourceContentHash")
        require(s.keys==identity+provenance+setOf("contentHash","copyPolicyVersion","title","description","workoutIds") && tuple(s) && provenance.all{s[it]==h[it]} && s["contentHash"]==h["snapshotHash"] && s.number("copyPolicyVersion")==1L && CustomExerciseProtocol.text(s.text("title"),80) && (s.text("description")=="" || CustomExerciseProtocol.text(s.text("description"),240,true)))
        val ids=s.ids("workoutIds");require(ids.size in 1..if(policy==1)1 else 3)
        val workouts=m.getValue("workouts").jsonArray;val plans=m.getValue("plans").jsonArray
        require(workouts.size==ids.size && plans.size==ids.size)
        docs[base]=h;docs["$base/snapshots/content"]=s
        val occurrences=mutableListOf<PlanOccurrence>();val allSlots=mutableListOf<Pair<String,String>>()
        for((n,wid) in ids.withIndex()) {
            val w=workouts[n].jsonObject;val p=plans[n].jsonObject
            require(w.keys==identity+setOf("workoutId","title","itemIds") && tuple(w) && w.text("workoutId")==wid && CustomExerciseProtocol.text(w.text("title"),40))
            val items=w.ids("itemIds");require(items.size in 1..12);allSlots+=items.map{wid to it};require(allSlots.size<=12 && allSlots.map{it.second}.distinct().size==allSlots.size)
            require(p.keys==identity+setOf("plannedWorkoutId","workoutId","scheduledInstantMillis","timeZoneId","status","revision")+(if(policy==2)setOf("horizonRevision") else emptySet()) && tuple(p) && p.text("workoutId")==wid && p.text("timeZoneId")=="UTC" && p.text("status")=="planned" && p.number("revision")==1L && (policy==1 || p.number("horizonRevision")==1L))
            val pid=p.text("plannedWorkoutId");require(CustomExerciseProtocol.validId(pid));occurrences+=PlanOccurrence(pid,wid,p.number("scheduledInstantMillis"))
            docs["$base/snapshots/content/workouts/$wid"]=w;docs["$base/plannedWorkouts/$pid"]=p
        }
        require(occurrences.map{it.plannedWorkoutId}.distinct().size==occurrences.size && occurrences.all{AssignmentContract.millis(it.scheduledInstantMillis)} && occurrences.first().scheduledInstantMillis==model.scheduledInstantMillis && occurrences.last().scheduledInstantMillis<=AssignmentContract.MAX_MILLIS-AssignmentContract.DAY_MS && occurrences.last().scheduledInstantMillis+AssignmentContract.DAY_MS==model.accessExpiresAtMillis)
        if(policy==2)require(model.plannedWorkoutIds==occurrences.map{it.plannedWorkoutId} && model.planHash==PlanFeasibility.planHash(occurrences) && occurrences.all{it.scheduledInstantMillis>model.preparedAtMillis!! && it.scheduledInstantMillis-model.preparedAtMillis<=AssignmentContract.DAY_MS} && occurrences.zipWithNext().all{(a,b)->a.scheduledInstantMillis<b.scheduledInstantMillis})
        val inv=m.getValue("inventory").jsonObject;val inventory=json.decodeFromJsonElement<AssignmentInventory>(inv)
        require(json.encodeToJsonElement(inventory)==inv && tuple(inv) && AssignmentReads.inventory(inventory,client,workspace,assignment,model.snapshotHash) && inventory.schedulePolicyVersion==model.schedulePolicyVersion && inventory.planHash==model.planHash)
        val required=docs.keys.filter{it!=base}.map{it.removePrefix("$base/")}+allSlots.map{(w,i)->"snapshots/content/workouts/$w/exercises/$i"}
        require(inventory.requiredPaths==required.sorted());docs["$base/manifests/download"]=inv;slots=allSlots
        docs.forEach{(path,v)->bounded(path,v)}
        return buildJsonObject {put("workspaceId",workspace);put("clientUid",client);put("assignmentId",assignment);put("schedulePolicyVersion",policy);put("assignmentRevision",1);put("horizonRevision",1);put("sourceContentHash",model.sourceContentHash);put("snapshotHash",model.snapshotHash);put("planHash",model.planHash?.let(::JsonPrimitive)?:JsonNull);put("metadataHash",commandDigest(metadataCanonical(m)))}
    }
    /** Times share a caller-owned monotonic origin; full rounded-up RTT is subtracted. */
    fun accept(body:String,started:Duration,received:Duration) {
        try {
            require(!closed && started>=Duration.ZERO && received.isFinite() && received>=started && started>=lastReceived && next<8 && (total==0 || next<total) && body.encodeToByteArray().size<=65536)
            val envelope=json.parseToJsonElement(body).jsonObject;require(envelope.keys==setOf("result"));val p=envelope.getValue("result").jsonObject
            val kind=p.text("kind");require(kind in setOf("metadata","items","final") && p.keys==setOf("packetVersion","kind","binding","packetIndex","totalPackets","serverNowMillis",when(kind){"metadata"->"metadata";"items"->"items";else->"header"}) && p.number("packetVersion")==1L && p.number("packetIndex")==next.toLong())
            val now=p.number("serverNowMillis");require(AssignmentContract.millis(now) && now>=lastServer)
            if(next==0){require(kind=="metadata");binding=metadata(p.getValue("metadata").jsonObject);total=2+(slots.size+1)/2}
            require(p["binding"]==binding && p.number("totalPackets")==total.toLong())
            val h=header!!;require(now<h.accessExpiresAtMillis && (h.preparedAtMillis==null || now>=h.preparedAtMillis))
            val roundTrip = received - started
            val wholeMillis = roundTrip.inWholeMilliseconds
            val chargedMillis = wholeMillis + if (roundTrip > wholeMillis.milliseconds) 1 else 0
            val remaining = h.accessExpiresAtMillis - now - chargedMillis
            require(remaining > 0)
            val packetExpiry = received + remaining.milliseconds
            require(packetExpiry.isFinite())
            expiry = minOf(expiry, packetExpiry)
            require(received < expiry)
            if(next in 1 until total-1) {
                require(kind=="items");val expected=slots.drop((next-1)*2).take(2);val entries=p.getValue("items").jsonArray;require(entries.size==expected.size)
                for((n,slot) in expected.withIndex()) {
                    val entry=entries[n].jsonObject;require(entry.keys==setOf("workoutId","itemId","document") && entry.text("workoutId")==slot.first && entry.text("itemId")==slot.second)
                    val path="$base/snapshots/content/workouts/${slot.first}/exercises/${slot.second}";val d=entry.getValue("document").jsonObject;bounded(path,d);require(!docs.containsKey(path))
                    // Complete exact item validation and all hashes occur before release below.
                    docs[path]=d
                }
            }else if(next==total-1){require(kind=="final" && p["header"]==docs[base]);PlanGraphFeasibility.policy(client,workspace,assignment,docs)}
            next++;lastServer=now;lastReceived=received
        }catch(e:Exception){deny();throw IllegalArgumentException("assignment-packet-unavailable",e)}
    }
    fun result(now:Duration):Map<String,JsonObject> {
        if(closed || next!=total || total<3 || !now.isFinite() || now<lastReceived || now>=expiry){deny();error("assignment-packet-unavailable")}
        return docs.toMap()
    }
    fun remainingMillis(now:Duration):Long {result(now);return (expiry-now).inWholeMilliseconds}
}
