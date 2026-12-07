import { test } from "node:test";
// The cases live in a helper so this suite does not add a direct importer of src/run-task.ts (affected-suite reach ratchet).
import {
  capsHoldExtraAdmissionAtZero, drainingPassSizesExtraLanes, expiringBudgetWinsResetAwareDraw,
  governorGateRecordsEachConsultation, laneTargetOfOneBoundsDrainingAdmission, noExpiringBudgetKeepsOriginalRouting,
  novemberSqueezeKeepsOneLane, reserveAndCreditsLastStillApply,
} from "#test/helpers/expiring-budget-dispatch-suite.js";

test("W1-T13848 criterion 1: an expiring weekly budget wins the reset-aware draw and records both weights",
  expiringBudgetWinsResetAwareDraw);

test("W1-T13848 criterion 2: no expiring budget, incomplete windows, and no clock preserve the original routing bytes",
  noExpiringBudgetKeepsOriginalRouting);

test("W1-T13848 criterion 3: reserve eligibility and credits-last still apply with reset-aware routing",
  reserveAndCreditsLastStillApply);

test("W1-T13848 criterion 4: a draining pass sizes extra lanes from measured spend and build length",
  drainingPassSizesExtraLanes);

test("W1-T13848 criterion 5: the November squeeze picks credits and keeps one lane", novemberSqueezeKeepsOneLane);

test("W1-T13848 criterion 6: the production gate records its evidence and reason on each consultation",
  governorGateRecordsEachConsultation);

test("W1-T13848 criterion 8: recent cash fallback, the backstop and missing measurements prevent extra admission",
  capsHoldExtraAdmissionAtZero);

test("W1-T13848 criterion 8: a daemon lane target of one bounds a draining admission with two extra lanes",
  laneTargetOfOneBoundsDrainingAdmission);
