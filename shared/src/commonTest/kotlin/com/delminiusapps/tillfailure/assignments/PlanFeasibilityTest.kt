package com.delminiusapps.tillfailure.assignments
import com.delminiusapps.tillfailure.invitations.*
import com.delminiusapps.tillfailure.persistence.AccountPersistenceEnvelope
import com.delminiusapps.tillfailure.persistence.AccountPersistencePrototype
import com.delminiusapps.tillfailure.persistence.PersistenceJson
import com.delminiusapps.tillfailure.programs.DraftBudget
import kotlinx.serialization.json.*
import kotlin.test.*
class PlanFeasibilityTest {
 private val vector="""{"action":"assign-program-plan","workspaceId":"w","idempotencyKey":"or1-b91f0176ec74475e8cf7406e25b7e9d3-assignment-vector","assignmentPlan":{"assignmentId":"00000000-0000-4000-8000-000000000003","clientUid":"B","templateId":"00000000-0000-4000-8000-000000000001","versionId":"v0000000001","versionNumber":1,"sourceContentHash":"b32edc3d3e84a4056d05d091c958b5a70705a5f5fad8981a9f0e575758ad557b","copyPolicyVersion":1,"snapshotHash":"8da61bd9833c4a36604381ebafc92f7cb17cc2427267110db43dbb9b76fceb87","authority":{"trainerLifecycleRevision":1,"trainerMembershipRevision":1,"clientLifecycleRevision":1,"clientMembershipRevision":1,"workspaceMembershipRevision":1,"clientOnboardingRevision":1},"preparedAtMillis":1800000000000,"accessExpiresAtMillis":1800086403000,"schedulePolicyVersion":2,"expectedHorizonRevision":0,"horizonRevision":1,"planHash":"22e034c871bf85ec157c149e72fc4d7a6afe1720443d5feec4de69bab9c6d60a","occurrences":[{"plannedWorkoutId":"00000000-0000-4000-8000-000000000200","workoutId":"00000000-0000-4000-8000-000000000100","scheduledInstantMillis":1800000001000},{"plannedWorkoutId":"00000000-0000-4000-8000-000000000201","workoutId":"00000000-0000-4000-8000-000000000101","scheduledInstantMillis":1800000002000},{"plannedWorkoutId":"00000000-0000-4000-8000-000000000202","workoutId":"00000000-0000-4000-8000-000000000102","scheduledInstantMillis":1800000003000}]}}"""
 @Test fun exactVectorAndStrictOldReaderCompatibility() {
  val d=PlanFeasibility.parse("A",vector)
  assertEquals("10ecf1aaf8995c961a9fc23628d051cfde08cf3beb124d55c005433ded765a8e",PlanFeasibility.hash("A",d))
  assertEquals("22e034c871bf85ec157c149e72fc4d7a6afe1720443d5feec4de69bab9c6d60a",d.assignmentPlan.planHash)
  assertFails{AssignmentContract.parseDescriptor("A",vector)}
  for(policy in listOf(0,1,3))assertFalse(PlanFeasibility.valid("A",d.copy(assignmentPlan=d.assignmentPlan.copy(schedulePolicyVersion=policy))))
  assertFalse(PlanFeasibility.valid("B",d))
  val base=AccountPersistenceEnvelope(uid="A")
  assertTrue(PlanFeasibility.admission(base,d));assertEquals(38,PlanFeasibility.states(base,d).size)
  assertEquals(d.assignmentPlan,PersistenceJson.format.decodeFromString(AccountPersistenceEnvelope.serializer(),PlanFeasibility.states(base,d).first().toString()).pendingInvitationCommands.single().assignmentPlan)
  assertFalse(PlanFeasibility.admission(base.copy(preferredWorkspaceId="x".repeat(36500)),d))
 }
 @Test fun exactTimeOrderAndImmutableDigest() {
  val d=PlanFeasibility.parse("A",vector);val a=d.assignmentPlan
  for(o in listOf(a.occurrences.reversed(),a.occurrences+a.occurrences.first(),a.occurrences.drop(1)))assertFalse(PlanFeasibility.valid("A",d.copy(assignmentPlan=a.copy(occurrences=o))))
  assertFalse(PlanFeasibility.valid("A",d.copy(assignmentPlan=a.copy(accessExpiresAtMillis=a.accessExpiresAtMillis+1))))
  assertFalse(PlanFeasibility.valid("A",d.copy(assignmentPlan=a.copy(preparedAtMillis=Long.MAX_VALUE))))
 }
 @Test fun typedLedgerBindsOriginalAndRetiresOnlyAfterDurableProof() {
  val descriptor = PlanFeasibility.parse("A", vector)
  val request = PlanProtocol.write(descriptor.workspaceId, descriptor.assignmentPlan, descriptor.idempotencyKey)
  val command = assertNotNull(request.pending("A"))
  val store = object : AccountPersistencePrototype {
   var value = AccountPersistenceEnvelope(uid = "A")
   override fun read(uid: String) = value.takeIf { uid == it.uid }
   override fun write(envelope: AccountPersistenceEnvelope) {
    value = PersistenceJson.format.decodeFromString(AccountPersistenceEnvelope.serializer(), DraftBudget.plaintext(envelope))
   }
   override fun delete(uid: String): Unit = error("Unexpected deletion")
  }
  assertEquals(PlanFeasibility.hash("A", descriptor), CommandResolution.hash(command))
  assertEquals(PlanFeasibility.id("A", descriptor), CommandResolution.id(command))
  val ledger = InvitationLedger(store)
  assertTrue(ledger.assignmentAdmission("A", request))
  assertTrue(ledger.prepare("A", request))
  assertFalse(ledger.prepare("A", request.copy(idempotencyKey = resolutionCommandKey("different-plan"))))
  assertFalse(ledger.prepare("B", CommandResolution.resolveRequest(command)))
  val resolution = CommandResolution.resolveRequest(command)
  assertTrue(ledger.prepare("A", resolution))
  assertFalse(ledger.prepare("A", request))
  val proof = PlanBudget.proofs(command).single { it.resolution?.outcome == "applied" }.resolution!!
  ledger.beforeRetirementForTest = { error("Retirement interrupted") }
  val outcome = InvitationOutcome(reply = InvitationReply(terminalOutcome = proof))
  assertEquals("storage-unavailable", ledger.settle("A", resolution, outcome).error)
  assertEquals(proof, store.value.pendingTerminalProof?.resolution)
  assertEquals(command, store.value.pendingTerminalProof?.command)
  assertTrue(store.value.pendingInvitationCommands.single().resolutionStarted)

  val restarted = InvitationLedger(store)
  assertNull(restarted.pending("A"))
  val retired = assertNotNull(restarted.lastSettled("A"))
  assertNull(retired.command)
  assertNull(retired.resolution)
  assertEquals(proof.requestHash, retired.marker?.requestHash)
  assertEquals("applied", retired.marker?.outcome)
  assertFalse(restarted.prepare("A", request))
  assertFalse(DraftBudget.plaintext(store.value).contains(descriptor.assignmentPlan.assignmentId))
 }
 @Test fun completeClientGraphWithoutSourceAccess() {
  val d=PlanFeasibility.parse("A",vector)
  val v=AssignmentContract.json.decodeFromString(com.delminiusapps.tillfailure.programs.ProgramVersion.serializer(),"""{"schemaVersion":1,"contentPolicyVersion":1,"workspaceId":"w","templateId":"00000000-0000-4000-8000-000000000001","ownerUid":"A","title":"S","description":"S","workouts":[{"id":"00000000-0000-4000-8000-000000000100","title":"S","items":[{"id":"00000000-0000-4000-8000-000000000010","sourceKind":"system","sourceId":"s00","sourceRevision":null,"sourceHash":"08ac0237c2a99d683becdbc31463e941fd2c0ee01a5d0e71d751e99400c30197","name":"S","prescription":{"sets":3,"reps":10,"restSeconds":60,"loadGrams":null},"instructions":"S","muscleGroups":["legs"],"equipment":["bodyweight"]},{"id":"00000000-0000-4000-8000-000000000013","sourceKind":"system","sourceId":"s03","sourceRevision":null,"sourceHash":"28da73506269b88ca382439a6a4232e6a6a7c05dd062655cb974b88688d35aa6","name":"S","prescription":{"sets":3,"reps":10,"restSeconds":60,"loadGrams":null},"instructions":"S","muscleGroups":["legs"],"equipment":["bodyweight"]},{"id":"00000000-0000-4000-8000-000000000016","sourceKind":"system","sourceId":"s06","sourceRevision":null,"sourceHash":"2e29471fed1eb5232aa6eba05cb5ffab4fa53f02f8384176442693dcb07fb214","name":"S","prescription":{"sets":3,"reps":10,"restSeconds":60,"loadGrams":null},"instructions":"S","muscleGroups":["legs"],"equipment":["bodyweight"]},{"id":"00000000-0000-4000-8000-000000000019","sourceKind":"system","sourceId":"s09","sourceRevision":null,"sourceHash":"3d5a35adf801f3958615eb0d43941792fe62fc23c5e3aad260c9e4738432565d","name":"S","prescription":{"sets":3,"reps":10,"restSeconds":60,"loadGrams":null},"instructions":"S","muscleGroups":["legs"],"equipment":["bodyweight"]}]},{"id":"00000000-0000-4000-8000-000000000101","title":"S","items":[{"id":"00000000-0000-4000-8000-000000000011","sourceKind":"system","sourceId":"s01","sourceRevision":null,"sourceHash":"062310db3c6cc960994df7c90ce5ef4ee0bbc93b58f40dcb34045880bb091acc","name":"S","prescription":{"sets":3,"reps":10,"restSeconds":60,"loadGrams":null},"instructions":"S","muscleGroups":["legs"],"equipment":["bodyweight"]},{"id":"00000000-0000-4000-8000-000000000014","sourceKind":"system","sourceId":"s04","sourceRevision":null,"sourceHash":"add52a60ace5dacd36d6b5691fc89884387310a3950818f08dcd47f06b5c89e5","name":"S","prescription":{"sets":3,"reps":10,"restSeconds":60,"loadGrams":null},"instructions":"S","muscleGroups":["legs"],"equipment":["bodyweight"]},{"id":"00000000-0000-4000-8000-000000000017","sourceKind":"system","sourceId":"s07","sourceRevision":null,"sourceHash":"06a971e86c71894e932c27ece1b7e5de975599cfaaf098f35e1d2da56f961461","name":"S","prescription":{"sets":3,"reps":10,"restSeconds":60,"loadGrams":null},"instructions":"S","muscleGroups":["legs"],"equipment":["bodyweight"]},{"id":"00000000-0000-4000-8000-000000000020","sourceKind":"system","sourceId":"s10","sourceRevision":null,"sourceHash":"d9131da91279d1acd49213d798cf7905f8a8029fd1c2e540fd13a0d9d407fa04","name":"S","prescription":{"sets":3,"reps":10,"restSeconds":60,"loadGrams":null},"instructions":"S","muscleGroups":["legs"],"equipment":["bodyweight"]}]},{"id":"00000000-0000-4000-8000-000000000102","title":"S","items":[{"id":"00000000-0000-4000-8000-000000000012","sourceKind":"system","sourceId":"s02","sourceRevision":null,"sourceHash":"0d0463a6df7c8a9d78c41101fb1e93968e87f6d27b0c0bbe5ea339db0745350b","name":"S","prescription":{"sets":3,"reps":10,"restSeconds":60,"loadGrams":null},"instructions":"S","muscleGroups":["legs"],"equipment":["bodyweight"]},{"id":"00000000-0000-4000-8000-000000000015","sourceKind":"system","sourceId":"s05","sourceRevision":null,"sourceHash":"9f192c735c852bae77c01c5726d7479f7d4b07600d5b72e53d45945647f2220a","name":"S","prescription":{"sets":3,"reps":10,"restSeconds":60,"loadGrams":null},"instructions":"S","muscleGroups":["legs"],"equipment":["bodyweight"]},{"id":"00000000-0000-4000-8000-000000000018","sourceKind":"system","sourceId":"s08","sourceRevision":null,"sourceHash":"10b64786cfc16b0e1023693fb8305a8409969c023fb25253ef9c0db75dbd3c10","name":"S","prescription":{"sets":3,"reps":10,"restSeconds":60,"loadGrams":null},"instructions":"S","muscleGroups":["legs"],"equipment":["bodyweight"]},{"id":"00000000-0000-4000-8000-000000000021","sourceKind":"system","sourceId":"s11","sourceRevision":null,"sourceHash":"4c1923c332cf5cc27cfaccc2023d5ca24478bc58a54e0d104231af1b8f558f6f","name":"S","prescription":{"sets":3,"reps":10,"restSeconds":60,"loadGrams":null},"instructions":"S","muscleGroups":["legs"],"equipment":["bodyweight"]}]}],"versionId":"v0000000001","versionNumber":1,"draftRevision":1,"draftHash":"7cc220b7090790981492f87c0d5e667a1f2f8109421581e7b5eb462edb8adb23","contentHash":"b32edc3d3e84a4056d05d091c958b5a70705a5f5fad8981a9f0e575758ad557b","publishedAtMillis":1}""")
  val all=PlanGraphFeasibility.documents("A",d,PlanFeasibility.copy(v,"A","w",d.assignmentPlan.templateId))
  val base="users/B/workspaces/w/assignedPrograms/${d.assignmentPlan.assignmentId}"
  val own=all.filterKeys{it==base || it.startsWith("$base/")}
  assertEquals(21,own.size);assertEquals(2,PlanGraphFeasibility.policy("B","w",d.assignmentPlan.assignmentId,own))
  assertFalse(AssignmentClientDocuments.valid("B","w",d.assignmentPlan.assignmentId,own))
  for((path,value) in own) {
   assertFalse(PlanGraphFeasibility.valid("B","w",d.assignmentPlan.assignmentId,own-path))
   assertFalse(PlanGraphFeasibility.valid("B","w",d.assignmentPlan.assignmentId,own+(path to JsonObject(value+("privateNote" to JsonPrimitive("excluded"))))))
  }
 }
}
