package com.delminiusapps.tillfailure.assignments

import com.delminiusapps.tillfailure.invitations.*
import com.delminiusapps.tillfailure.persistence.*
import com.delminiusapps.tillfailure.programs.DraftBudget
import kotlinx.serialization.json.*

object PlanProtocol {
    const val ISSUANCE_ENABLED=false
    fun write(workspace:String,plan:PlanCreate,key:String)=InvitationRequest("assign-program-plan",workspaceId=workspace,idempotencyKey=key,assignmentPlan=plan)
    fun descriptor(p:PendingInvitationCommand)=PlanDescriptor(p.action,p.workspaceId?:"",p.idempotencyKey,requireNotNull(p.assignmentPlan))
    fun validRequest(r:InvitationRequest,uid:String?=null):Boolean {
        val caller=uid?:if(r.assignmentPlan?.clientUid=="wire")"wire-caller" else "wire"
        return r.action=="assign-program-plan" && r.copy(workspaceId=null,idempotencyKey=null,assignmentPlan=null)==InvitationRequest("assign-program-plan") && r.assignmentPlan?.let{PlanFeasibility.transportFits(caller,PlanDescriptor(r.action,r.workspaceId?:"",r.idempotencyKey?:"",it))}==true
    }
    fun validDecision(r:InvitationRequest,v:PlanDecision)=r.assignmentPlan?.let { a->v.replayed!=null && v.status in PlanFeasibility.statuses && v.copy(replayed=null)==PlanFeasibility.decision(PlanDescriptor(r.action,r.workspaceId!!,r.idempotencyKey!!,a),v.status) }==true
    fun parse(r:InvitationRequest,body:String?):InvitationReply {
        require(validRequest(r) && body!=null && body.encodeToByteArray().size<=4096)
        val o=AssignmentContract.json.parseToJsonElement(body);val v=AssignmentContract.json.decodeFromJsonElement<PlanDecision>(o)
        require(AssignmentContract.json.encodeToJsonElement(v)==o && validDecision(r,v));return InvitationReply(planDecision=v)
    }
}

/** Production typed states must fit the same unchanged native/storage boundary as PR2a. */
object PlanBudget {
    fun pendingFits(p:PendingInvitationCommand)=runCatching {PlanFeasibility.transportFits(p.uid,PlanProtocol.descriptor(p)) && PersistenceJson.format.encodeToString(PendingInvitationCommand.serializer(),p).encodeToByteArray().size<=16384}.getOrDefault(false)
    fun proofs(p:PendingInvitationCommand):List<CommandTerminalProof> {
        val d=PlanProtocol.descriptor(p)
        return PlanFeasibility.statuses.flatMap{status->listOf(false,true).map{replay->CommandTerminalProof(p,"normal-v1",acknowledgment=InvitationReply(planDecision=PlanFeasibility.decision(d,status).copy(replayed=replay)))}}+
            listOf("applied","not-applied-conflict","not-applied-fenced").map{outcome->CommandTerminalProof(p,"resolution-v1",resolution=CommandResolutionReply(1,PlanFeasibility.KIND,CommandResolution.id(p),PlanFeasibility.HASH_VERSION,CommandResolution.hash(p),outcome,AssignmentContract.MAX_MILLIS))}
    }
    fun states(r:AccountPersistenceEnvelope,p:PendingInvitationCommand)=listOf(r.copy(pendingInvitationCommands=listOf(p),pendingTerminalProof=null))+proofs(p).flatMap{proof->listOf(r.copy(pendingInvitationCommands=listOf(p),pendingTerminalProof=proof),r.copy(pendingInvitationCommands=emptyList(),pendingTerminalProof=null,lastSettledCommand=proof.retired()))}
    fun admission(r:AccountPersistenceEnvelope,p:PendingInvitationCommand)=runCatching {
        require(p.action=="assign-program-plan" && validPendingCommand(p.uid,p) && r.uid==p.uid && pendingFits(p))
        require(r.switchMarker==null && r.offlineAccessGrant==null && r.downloadManifests.isEmpty() && r.workoutRecoverySnapshot==null && r.mutationJournal.isEmpty() && r.pendingUploads.isEmpty())
        require(r.pendingInvitationCommands.isEmpty() && r.pendingTerminalProof==null && r.lastSettledCommand?.consumed(p)!=true)
        listOf(p,p.copy(resolutionStarted=true)).all{command->states(r,command).all{state->
            val candidates=if(state.pendingInvitationCommands.isEmpty())listOf(state,state.copy(switchMarker=AccountSwitchMarker(departingUid=p.uid,accountEpoch=Long.MAX_VALUE,state="SwitchingOut"))) else listOf(state)
            candidates.all{val n=DraftBudget.plaintext(it).encodeToByteArray().size;n<=36500 && DraftBudget.swiftEncryptedUpperBound(n)<=98304}
        }}
    }.getOrDefault(false)
}
