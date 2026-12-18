package com.delminiusapps.tillfailure.assignments

import com.delminiusapps.tillfailure.exercises.*
import com.delminiusapps.tillfailure.programs.*
import com.delminiusapps.tillfailure.invitations.resolutionCommandKey
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.*

@Serializable data class PlanPreparation(val workspaceId:String,val assignmentPlan:PlanCreate,val preview:AssignmentPreview) {
    fun complete(uid:String,items:List<PublicationItem>):AssignmentCopy {
        var offset=0
        val workouts=preview.workouts.map{w->val selected=items.drop(offset).take(w.itemIds.size);offset+=selected.size;require(selected.map{it.id}==w.itemIds && selected.all{it.valid()});PublicationWorkout(w.id,w.title,selected)}
        require(offset==items.size && workouts.map{it.id}==assignmentPlan.occurrences.map{it.workoutId})
        val copy=AssignmentCopy(1,preview.title,preview.description,workouts);val content=PublicationContent(1,workspaceId,assignmentPlan.templateId,uid,copy.title,copy.description,copy.workouts)
        require(content.valid(uid,workspaceId) && PublicationProtocol.contentHash(content)==assignmentPlan.sourceContentHash && AssignmentContract.copyHash(copy)==assignmentPlan.snapshotHash);return copy
    }
    override fun toString()="PlanPreparation(redacted)"
}
object PlanReads {
    private val json=AssignmentContract.json
    private fun preview(v:AssignmentPreview):Boolean=v.copyPolicyVersion==1 && CustomExerciseProtocol.text(v.title,80) && (v.description=="" || CustomExerciseProtocol.text(v.description,240,true)) && v.workouts.size in 1..3 && v.workouts.map{it.id}.let{it.distinct()==it && it.all(CustomExerciseProtocol::validId)} && v.workouts.all{CustomExerciseProtocol.text(it.title,40) && it.itemIds.isNotEmpty()} && v.workouts.flatMap{it.itemIds}.let{it.size in 1..12 && it.distinct()==it && it.all(CustomExerciseProtocol::validId)}
    fun result(scope:ExerciseScope,r:AssignmentReadRequest,o:JsonObject):AssignmentReadResult {
        require(scope.uid!=r.clientUid && o["workspaceId"]==JsonPrimitive(r.workspaceId))
        return when(r.action) {
            "assignment-plan-prepare"->{val p=json.decodeFromJsonElement<PlanPreparation>(o);val a=p.assignmentPlan
                require(json.encodeToJsonElement(p)==o && PlanFeasibility.transportFits(scope.uid,PlanDescriptor("assign-program-plan",r.workspaceId,resolutionCommandKey("preview"),a)) && a.clientUid==r.clientUid && a.templateId==r.templateId && a.versionId==r.versionId && a.occurrences.map{it.scheduledInstantMillis}==r.scheduledInstantsMillis && p.preview.workouts.map{it.id}==a.occurrences.map{it.workoutId} && preview(p.preview));AssignmentReadResult(planPreparation=p)}
            "assignment-plan-source"->{require(o.keys==setOf("workspaceId","clientUid","templateId","versionId","sourceContentHash","snapshotHash","preview") && o["clientUid"]==JsonPrimitive(r.clientUid) && o["templateId"]==JsonPrimitive(r.templateId) && o["versionId"]==JsonPrimitive(r.versionId) && PublicationProtocol.hash(o.getValue("sourceContentHash").jsonPrimitive.content) && PublicationProtocol.hash(o.getValue("snapshotHash").jsonPrimitive.content));val p=json.decodeFromJsonElement<AssignmentPreview>(o.getValue("preview"));require(json.encodeToJsonElement(p)==o["preview"] && preview(p));AssignmentReadResult(sourcePreview=p,document=o)}
            else->{val a=r.assignmentPlan!!;require(o.keys==setOf("workspaceId","clientUid","workoutId","sourceContentHash","snapshotHash","item") && o["clientUid"]==JsonPrimitive(r.clientUid) && o["workoutId"]==JsonPrimitive(r.workoutId) && o["sourceContentHash"]==JsonPrimitive(a.sourceContentHash) && o["snapshotHash"]==JsonPrimitive(a.snapshotHash));val item=json.decodeFromJsonElement<PublicationItem>(o.getValue("item"));require(json.encodeToJsonElement(item)==o["item"] && item.id==r.itemId && item.valid() && o.getValue("item").toString().encodeToByteArray().size<=24576);AssignmentReadResult(item=item)}
        }
    }
    fun packetResult(scope:ExerciseScope,r:AssignmentReadRequest,o:JsonObject):AssignmentReadResult {
        require(scope.uid!=r.clientUid && o["kind"]==JsonPrimitive(r.kind) && o["packetIndex"]==JsonPrimitive(r.packetIndex) && o.getValue("binding").jsonObject.let{it["workspaceId"]==JsonPrimitive(r.workspaceId) && it["clientUid"]==JsonPrimitive(r.clientUid) && it["assignmentId"]==JsonPrimitive(r.assignmentId)})
        return AssignmentReadResult(packet=buildJsonObject{put("result",o)}.toString())
    }
    fun project(client:String,wid:String,aid:String,docs:Map<String,JsonObject>):Pair<AssignmentCopy,List<PlanOccurrence>> {
        PlanGraphFeasibility.policy(client,wid,aid,docs)
        val base="users/$client/workspaces/$wid/assignedPrograms/$aid";val s=docs.getValue("$base/snapshots/content")
        val workouts=s.getValue("workoutIds").jsonArray.map { id->val workout=id.jsonPrimitive.content;val w=docs.getValue("$base/snapshots/content/workouts/$workout")
            PublicationWorkout(workout,w.getValue("title").jsonPrimitive.content,w.getValue("itemIds").jsonArray.map { itemId->val item=docs.getValue("$base/snapshots/content/workouts/$workout/exercises/${itemId.jsonPrimitive.content}")
                json.decodeFromJsonElement<PublicationItem>(JsonObject((item-setOf("schemaVersion","workspaceId","clientId","assignmentId","schedulePolicyVersion","snapshotId","workoutId","itemId"))+("id" to item.getValue("itemId"))))
            })
        }
        val plans=docs.filterKeys{it.startsWith("$base/plannedWorkouts/")}.values.associateBy{it.getValue("workoutId").jsonPrimitive.content}
        return AssignmentCopy(1,s.getValue("title").jsonPrimitive.content,s.getValue("description").jsonPrimitive.content,workouts) to workouts.map{w->val p=plans.getValue(w.id);PlanOccurrence(p.getValue("plannedWorkoutId").jsonPrimitive.content,w.id,p.getValue("scheduledInstantMillis").jsonPrimitive.long)}
    }
}
