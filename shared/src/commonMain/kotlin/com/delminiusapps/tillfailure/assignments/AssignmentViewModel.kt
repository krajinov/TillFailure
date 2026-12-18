package com.delminiusapps.tillfailure.assignments

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.delminiusapps.tillfailure.exercises.ExerciseScope
import com.delminiusapps.tillfailure.firebase.FirebaseCancellation
import com.delminiusapps.tillfailure.invitations.*
import com.delminiusapps.tillfailure.programs.*
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.*
import kotlin.time.Clock
import kotlin.time.Instant
import kotlin.time.TimeSource
import kotlin.time.TimeMark
import kotlin.time.Duration
import kotlin.time.Duration.Companion.milliseconds

data class AssignmentScope(val uid:String,val workspaceId:String,val clientUid:String,val role:String,val epoch:Long) {
    fun read()=ExerciseScope(uid,workspaceId,epoch)
}
data class AssignmentState(val scope:AssignmentScope?=null,val busy:Boolean=false,val error:String?=null,val headers:List<AssignmentHeader> = emptyList(),
    val after:AssignmentCursor?=null,val afterId:String?=null,val templates:List<DraftRow> = emptyList(),val templateNext:String?=null,val templateId:String?=null,
    val versions:List<VersionRow> = emptyList(),val versionNext:String?=null,val versionId:String?=null,val schedule:String="",val preparation:AssignmentPreparation?=null,
    val preview:AssignmentCopy?=null,val confirm:Boolean=false,val pending:PendingInvitationCommand?=null,val content:AssignmentCopy?=null,val detail:AssignmentHeader?=null,val plan:AssignmentPlanDocument?=null,val notice:String?=null,val sourcePreview:AssignmentPreview?=null,val schedules:List<String> = emptyList(),val planPreparation:PlanPreparation?=null,val occurrences:List<PlanOccurrence> = emptyList())
sealed interface AssignmentEvent {
    data object Refresh:AssignmentEvent
    data object Next:AssignmentEvent
    data object NextTemplates:AssignmentEvent
    data object NextVersions:AssignmentEvent
    data class Template(val id:String):AssignmentEvent
    data class Version(val id:String):AssignmentEvent
    data class Schedule(val text:String):AssignmentEvent
    data class OccurrenceSchedule(val index:Int,val text:String):AssignmentEvent
    data object Prepare:AssignmentEvent
    data object Confirm:AssignmentEvent
    data object Submit:AssignmentEvent
    data object Cancel:AssignmentEvent
    data class Open(val id:String):AssignmentEvent
    data object CloseDetail:AssignmentEvent
}

/** All unsent content is destination memory. UID/role/workspace/epoch and generation fence
 * every callback. Transport cancellation never cancels an admitted protected command. */
class AssignmentViewModel internal constructor(private val repository:AssignmentRepository,private val drafts:DraftRepository?,
    private val wallClock:Clock,private val timeSource:TimeSource):ViewModel() {
    constructor(repository:AssignmentRepository,drafts:DraftRepository?=null):this(repository,drafts,Clock.System,TimeSource.Monotonic)
    private val mutable=MutableStateFlow(AssignmentState());val state=mutable.asStateFlow()
    private var generation=0L;private var active=false;private val operations=mutableListOf<FirebaseCancellation>();private var expiry:Job?=null
    private fun invalidate(){generation++;operations.forEach{it.cancel()};operations.clear();expiry?.cancel();expiry=null}
    fun attach(scope:AssignmentScope) {invalidate();active=true;mutable.value=AssignmentState(scope=scope,schedule=Instant.fromEpochMilliseconds(wallClock.now().toEpochMilliseconds()+3600000).toString());refresh()}
    fun clear(){invalidate();active=false;mutable.value=AssignmentState()}
    private fun owned(scope:AssignmentScope,g:Long)=active && mutable.value.scope==scope && generation==g
    private fun elapsedMillis(mark:TimeMark):Long {val elapsed=mark.elapsedNow();val whole=elapsed.inWholeMilliseconds
        return if(elapsed<Duration.ZERO || elapsed.isInfinite())-1 else if(elapsed>whole.milliseconds)whole+1 else whole}
    private fun fail(message:String){invalidate();mutable.value=mutable.value.copy(busy=false,error=message,content=null,detail=null,plan=null,preview=null,preparation=null,planPreparation=null,occurrences=emptyList(),confirm=false)}
    private fun read(r:AssignmentReadRequest,block:(AssignmentReadResult)->Unit) {
        val scope=mutable.value.scope?:return;val g=generation
        operations+=repository.read(scope.read(),r) { result->if(owned(scope,g)) {if(result.error!=null)fail("Content unavailable. Refresh to recheck access.") else block(result)} }
    }
    private fun refresh() {
        val scope=mutable.value.scope?:return;invalidate();mutable.value=mutable.value.copy(busy=true,error=null,content=null,detail=null,plan=null,occurrences=emptyList(),preview=null,preparation=null,planPreparation=null,sourcePreview=null,schedules=emptyList(),confirm=false,pending=repository.commands.pending(scope.uid))
        read(AssignmentReadRequest(if(scope.role=="trainer")"assignment-list" else "client-assignment-list",scope.workspaceId,scope.clientUid)) {r->
            mutable.value=mutable.value.copy(busy=false,headers=r.headers,after=r.after,afterId=r.afterId)
            if(scope.role=="trainer" && drafts!=null && repository.commands.pending(scope.uid)==null)templates(null)
        }
    }
    private fun templates(after:String?) {
        val scope=mutable.value.scope?:return;val g=generation
        operations+=drafts?.read(scope.read(),DraftReadRequest(scope.workspaceId,"draft-list",afterId=after)) {r->if(owned(scope,g))mutable.value=mutable.value.copy(templates=if(r.error==null)r.items else emptyList(),templateNext=r.nextId,error=r.error?.let{"Versions unavailable. Refresh to recheck access."}) }?:return
    }
    private fun versions(id:String,before:String?=null) {
        val scope=mutable.value.scope?:return;invalidate();mutable.value=mutable.value.copy(busy=true,templateId=id,versionId=null,versions=emptyList(),preparation=null,planPreparation=null,sourcePreview=null,schedules=emptyList(),preview=null,confirm=false,error=null);val g=generation
        operations+=drafts?.publication(scope.read(),PublicationReadRequest(scope.workspaceId,id,"version-list",beforeId=before)) {r->if(owned(scope,g))mutable.value=mutable.value.copy(busy=false,versions=r.items,versionNext=r.nextId,error=r.error?.let{"Versions unavailable."}) }?:return
    }
    fun onEvent(event:AssignmentEvent) {
        val s=mutable.value;val scope=s.scope?:return
        when(event) {
            AssignmentEvent.Refresh->refresh()
            AssignmentEvent.Next->{if(!s.busy && (s.after!=null || s.afterId!=null)){invalidate();mutable.value=s.copy(busy=true,error=null);read(AssignmentReadRequest(if(scope.role=="trainer")"assignment-list" else "client-assignment-list",scope.workspaceId,scope.clientUid,after=s.after,afterId=s.afterId)){r->mutable.value=mutable.value.copy(busy=false,headers=r.headers,after=r.after,afterId=r.afterId)}}}
            AssignmentEvent.NextTemplates->if(!s.busy && s.templateNext!=null)templates(s.templateNext)
            AssignmentEvent.NextVersions->if(!s.busy && s.templateId!=null && s.versionNext!=null)versions(s.templateId,s.versionNext)
            is AssignmentEvent.Template->if(!s.busy && s.templates.any{it.templateId==event.id})versions(event.id)
            is AssignmentEvent.Version->if(!s.busy && s.templateId!=null && s.versions.any{it.versionId==event.id}) {
                invalidate();mutable.value=s.copy(busy=true,versionId=event.id,preparation=null,planPreparation=null,sourcePreview=null,schedules=emptyList(),preview=null,confirm=false,error=null)
                read(AssignmentReadRequest("assignment-plan-source",scope.workspaceId,scope.clientUid,s.templateId,event.id)){r->
                    if(r.document?.get("sourceContentHash")!=JsonPrimitive(s.versions.single{it.versionId==event.id}.contentHash)){fail("Version changed. Select it again.");return@read}
                    val p=r.sourcePreview?:return@read;mutable.value=mutable.value.copy(busy=false,sourcePreview=p,schedules=List(p.workouts.size){""})
                }
            }
            is AssignmentEvent.OccurrenceSchedule->if(!s.busy && event.index in s.schedules.indices && event.text.length<=40){invalidate();mutable.value=s.copy(schedules=s.schedules.mapIndexed{i,text->if(i==event.index)event.text else text},preparation=null,planPreparation=null,preview=null,confirm=false,error=null)}
            is AssignmentEvent.Schedule->if(!s.busy && event.text.length<=40)mutable.value=s.copy(schedule=event.text,preparation=null,planPreparation=null,preview=null,confirm=false)
            AssignmentEvent.Prepare->{if(s.busy || scope.role!="trainer" || s.pending!=null || s.templateId==null || s.versionId==null)return
                val source=s.sourcePreview?:return
                val instants=runCatching{s.schedules.map{require(it.endsWith("Z"));val instant=Instant.parse(it);require(instant.nanosecondsOfSecond%1000000==0);instant.toEpochMilliseconds()}.also{require(it.size==source.workouts.size && it.zipWithNext().all{(a,b)->a<b})}}.getOrNull()
                if(instants==null){mutable.value=s.copy(error="Enter one integral UTC instant ending in Z per workout, increasing in source order.");return}
                invalidate();mutable.value=s.copy(busy=true,error=null,preview=null,preparation=null,planPreparation=null,confirm=false)
                read(AssignmentReadRequest("assignment-plan-prepare",scope.workspaceId,scope.clientUid,s.templateId,s.versionId,scheduledInstantsMillis=instants)){r->
                    val p=r.planPreparation?:return@read
                    if(p.preview!=source || p.assignmentPlan.sourceContentHash!=s.versions.single{it.versionId==s.versionId}.contentHash){fail("Version changed. Select it again.");return@read}
                    val items=mutableListOf<PublicationItem>();val slots=p.preview.workouts.flatMap{w->w.itemIds.map{w.id to it}}
                    fun next(index:Int){if(index==slots.size){val copy=runCatching{p.complete(scope.uid,items)}.getOrNull();mutable.value=mutable.value.copy(busy=false,planPreparation=if(copy!=null)p else null,preview=copy,error=if(copy==null)"Complete preview could not be verified." else null);return}
                        val (workout,item)=slots[index];read(AssignmentReadRequest("assignment-plan-preview-item",scope.workspaceId,scope.clientUid,assignmentPlan=p.assignmentPlan,workoutId=workout,itemId=item)){result->items+=result.item?:return@read;next(index+1)}
                    };next(0)
                }
            }
            AssignmentEvent.Confirm->if(!s.busy && s.preview!=null && s.planPreparation!=null && s.pending==null)mutable.value=s.copy(confirm=true)
            AssignmentEvent.Cancel->if(!s.busy)mutable.value=s.copy(confirm=false,preview=null,preparation=null,planPreparation=null)
            AssignmentEvent.Submit->{if(!repository.planIssuanceEnabled || !PlanProtocol.ISSUANCE_ENABLED || s.busy || !s.confirm || s.preview==null || s.planPreparation==null || s.pending!=null)return
                val request=PlanProtocol.write(scope.workspaceId,s.planPreparation.assignmentPlan,repository.commands.newCommandKey())
                if(!repository.commands.assignmentAdmission(scope.uid,request)){mutable.value=s.copy(error="Protected storage cannot admit this assignment.",confirm=false);return}
                invalidate();val g=generation;mutable.value=s.copy(busy=true,confirm=false)
                operations+=repository.commands.execute(scope.uid,request){outcome->if(owned(scope,g)) {
                    mutable.value=mutable.value.copy(busy=false,preview=null,preparation=null,planPreparation=null,pending=repository.commands.pending(scope.uid),notice=outcome.reply?.planDecision?.status,error=outcome.error?.let{"Outcome unresolved. Open Invitations and recovery."})
                    if(outcome.error==null && !outcome.ambiguous)refresh()
                }}
            }
            is AssignmentEvent.Open->if(!s.busy && s.headers.any{it.assignmentId==event.id})load(event.id)
            AssignmentEvent.CloseDetail->refresh()
        }
    }
    private fun load(aid:String) {
        val s=mutable.value;val scope=s.scope?:return;invalidate();mutable.value=s.copy(busy=true,error=null,detail=null,content=null,plan=null,occurrences=emptyList(),preview=null,preparation=null,planPreparation=null)
        if(scope.role=="trainer"){loadPackets(aid,scope);return}
        val base="users/${scope.clientUid}/workspaces/${scope.workspaceId}/assignedPrograms/$aid";val docs=mutableMapOf<String,JsonObject>();val own=scope.role=="client"
        fun document(relative:String,done:(JsonObject)->Unit)=read(AssignmentReadRequest(if(own)"client-assignment-document" else "assignment-document",scope.workspaceId,scope.clientUid,assignmentId=aid,relativePath=relative)){r->r.document?.let(done)}
        fun content(h:AssignmentHeader,inventory:AssignmentInventory) {
            if(!AssignmentReads.inventory(inventory,scope.clientUid,scope.workspaceId,aid,h.snapshotHash)){mutable.value=mutable.value.copy(busy=false,error="Incomplete assignment.");return}
            val paths=inventory.requiredPaths
            fun finish() {
                val headerStarted=timeSource.markNow()
                read(AssignmentReadRequest(if(own)"client-assignment-document" else "assignment-document",scope.workspaceId,scope.clientUid,assignmentId=aid,relativePath="")){lastRead->
                    if(lastRead.document!=docs[base]){fail("Assignment changed. Refresh.");return@read}
                    val projected=runCatching{PlanReads.project(scope.clientUid,scope.workspaceId,aid,docs)}.getOrNull()
                    if(projected==null){fail("Complete assignment could not be verified.");return@read}
                    val (copied,occurrences)=projected
                    val first=occurrences.first();val plan=AssignmentPlanDocument(1,scope.workspaceId,scope.clientUid,aid,"content",first.plannedWorkoutId,first.workoutId,first.scheduledInstantMillis,"UTC","planned",1)
                    fun display(remaining:Long) {
                        if(remaining<=0){fail("Assignment expired.");return}
                        mutable.value=mutable.value.copy(busy=false,detail=h,content=copied,plan=plan,occurrences=occurrences)
                        val g=generation
                        expiry=viewModelScope.launch{delay(remaining.coerceAtMost(86400000L*2));if(owned(scope,g))fail("Assignment expired. Refresh to recheck access.")}
                    }
                    fun remaining(now:Long?,elapsed:Long):Long?=now?.takeIf{AssignmentContract.millis(it) && it<h.accessExpiresAtMillis && elapsed>=0}?.let{h.accessExpiresAtMillis-it-elapsed}
                    if(own){val started=timeSource.markNow();read(AssignmentReadRequest("client-assignment-time",scope.workspaceId,scope.clientUid,assignmentId=aid)){time->
                        val o=time.document;val now=time.serverNowMillis
                        val bound=remaining(now,elapsedMillis(started))
                        if(bound==null || o?.get("snapshotHash")!=JsonPrimitive(h.snapshotHash) || o["accessExpiresAtMillis"]!=JsonPrimitive(h.accessExpiresAtMillis)){fail("Assignment unavailable.");return@read}
                        display(bound)
                    }}else {
                        val bound=remaining(lastRead.serverNowMillis,elapsedMillis(headerStarted))
                        if(bound==null)fail("Assignment unavailable.") else display(bound)
                    }
                }
            }
            fun next(index:Int){if(index==paths.size){finish();return};document(paths[index]){value->docs["$base/${paths[index]}"]=value;next(index+1)}};next(0)
        }
        if(own)document(""){raw->val h=runCatching{AssignmentReads.header(raw,scope.clientUid,scope.workspaceId,aid)}.getOrNull();if(h==null){mutable.value=mutable.value.copy(busy=false,error="Assignment unavailable.");return@document};docs[base]=raw
            document("manifests/download"){rawInventory->val inventory=runCatching{AssignmentContract.json.decodeFromJsonElement<AssignmentInventory>(rawInventory).also{require(AssignmentContract.json.encodeToJsonElement(it)==rawInventory)}}.getOrNull()
                if(inventory==null){mutable.value=mutable.value.copy(busy=false,error="Incomplete assignment.");return@document};docs["$base/manifests/download"]=rawInventory;content(h,inventory)}
        }else read(AssignmentReadRequest("assignment-get",scope.workspaceId,scope.clientUid,assignmentId=aid)){r->val h=r.headers.single();docs[base]=AssignmentContract.json.encodeToJsonElement(h).jsonObject;docs["$base/manifests/download"]=AssignmentContract.json.encodeToJsonElement(r.inventory!!).jsonObject;content(h,r.inventory)}
    }
    private fun loadPackets(aid:String,scope:AssignmentScope) {
        val origin=timeSource.markNow();val assembly=PlanPackets(scope.clientUid,scope.workspaceId,aid)
        fun now()=origin.elapsedNow()
        fun next(){val index=assembly.nextIndex;val total=assembly.totalPackets;val kind=if(index==0)"metadata" else if(index==total-1)"final" else "items";val started=now()
            read(AssignmentReadRequest("assignment-packet",scope.workspaceId,scope.clientUid,assignmentId=aid,kind=kind,packetIndex=index,metadataHash=assembly.metadataHash)){r->
                val valid=runCatching{assembly.accept(r.packet?:error("missing-packet"),started,now())}.isSuccess
                if(!valid){fail("Complete assignment could not be verified.");return@read}
                if(assembly.nextIndex<assembly.totalPackets){next();return@read}
                val current=now();val projected=runCatching{val docs=assembly.result(current);val h=AssignmentReads.header(docs.getValue("users/${scope.clientUid}/workspaces/${scope.workspaceId}/assignedPrograms/$aid"),scope.clientUid,scope.workspaceId,aid);require(h.trainerId==scope.uid);Triple(h,PlanReads.project(scope.clientUid,scope.workspaceId,aid,docs),assembly.remainingMillis(current))}.getOrNull()
                if(projected==null){fail("Assignment unavailable.");return@read}
                val (h,content,remaining)=projected
                if(remaining<=0){fail("Assignment expired.");return@read}
                mutable.value=mutable.value.copy(busy=false,detail=h,content=content.first,occurrences=content.second)
                val g=generation;expiry=viewModelScope.launch{delay(remaining.coerceAtMost(2*AssignmentContract.DAY_MS));if(owned(scope,g))fail("Assignment expired. Refresh to recheck access.")}
            }
        };next()
    }
    override fun onCleared(){clear()}
}
