import "./setup/hermetic.mjs";
import test from "node:test";
import { runStudioScenario } from "../scripts/studio-scheduler-scenarios.mjs";

test("1h: two authorized Deliver promises transfer one slot on block and resume from the saved checkpoint",
  () => runStudioScenario("1h"));

test("3h: five projects account for every promise across preemption, Explore stops, handoffs and restarts",
  () => runStudioScenario("3h"));

test("lifecycle: project switches, tangent capture, unanswered questions, Park and Hold here preserve position",
  () => runStudioScenario("lifecycle"));
