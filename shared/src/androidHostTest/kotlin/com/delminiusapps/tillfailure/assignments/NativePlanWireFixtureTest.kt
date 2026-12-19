package com.delminiusapps.tillfailure.assignments

import kotlinx.serialization.json.*
import org.junit.Assume.assumeTrue
import java.nio.file.Files
import java.nio.file.Path
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.time.Duration.Companion.milliseconds

/** Opt-in replay of actual callable bodies, including the independently generated metadata hash. */
class NativePlanWireFixtureTest {
    @Test
    fun acceptsCompleteCallableSequenceWithFractionalLatencies() {
        val fixture = System.getenv("TF_M7_PR2B_WIRE_FIXTURE")
        assumeTrue("Callable export requires explicit opt-in", fixture != null)
        val packetSet = Json.parseToJsonElement(Files.readAllBytes(Path.of(fixture!!)).decodeToString()).jsonObject
        val assembly = PlanPackets(
            packetSet.getValue("client").jsonPrimitive.content,
            packetSet.getValue("workspace").jsonPrimitive.content,
            packetSet.getValue("assignment").jsonPrimitive.content,
        )
        val bodies = packetSet.getValue("bodies").jsonArray
        assertEquals(8, bodies.size)
        for ((index, body) in bodies.withIndex()) {
            assembly.accept(body.jsonPrimitive.content, (index * 0.4).milliseconds, (index * 0.4 + 0.3).milliseconds)
        }
        assertEquals(21, assembly.result(4.milliseconds).size)
    }
}
