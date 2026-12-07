import { test } from "node:test";
import {
  aDaemonLaneTargetOfOneBoundsTheExtraLanes, aDrainingPassSizesExtraLanesFromMeasuredSpend, anArchivedCashFallbackOrAnUnreadRotationHoldsExtraLanes,
  anExpiringBudgetWinsTheResetAwareDraw, anInWindowRotationStillAdmitsFromItsArchivedAssignments,
  cashFallbackBackstopAndMissingMeasurementsHoldExtraLanes, eligibilityAndCreditsLastSurviveResetAwareRouting,
  noExpiringBudgetKeepsTheOriginalRoutingBytes, theGovernorRecordsItsExpiringBudgetEvidence, theNovemberSqueezeKeepsCreditsAndOneLane,
} from "#test/helpers/expiring-budget-dispatch-suite.js";

test("W1-T13848 criterion 1: an expiring weekly budget wins the reset-aware draw and records both weights",
  anExpiringBudgetWinsTheResetAwareDraw);
test("W1-T13848 criterion 2: no expiring budget, incomplete windows, and no clock preserve the original routing bytes",
  noExpiringBudgetKeepsTheOriginalRoutingBytes);
test("W1-T13848 criterion 3: reserve eligibility and credits-last still apply with reset-aware routing",
  eligibilityAndCreditsLastSurviveResetAwareRouting);
test("W1-T13848 criterion 4: a draining pass sizes extra lanes from measured spend and build length",
  aDrainingPassSizesExtraLanesFromMeasuredSpend);
test("W1-T13848 criterion 4: a rotation inside the flow window still admits from the assignments it archived",
  anInWindowRotationStillAdmitsFromItsArchivedAssignments);
test("W1-T13848 criterion 5: the November squeeze picks credits and keeps one lane", theNovemberSqueezeKeepsCreditsAndOneLane);
test("W1-T13848 criterion 6: the production gate records its evidence and reason on each consultation",
  theGovernorRecordsItsExpiringBudgetEvidence);
test("W1-T13848 criterion 8: recent cash fallback, the backstop and missing measurements prevent extra admission",
  cashFallbackBackstopAndMissingMeasurementsHoldExtraLanes);
test("W1-T13848 criterion 8: a daemon lane target of one bounds a draining admission with two extra lanes",
  aDaemonLaneTargetOfOneBoundsTheExtraLanes);
test("W1-T13848 criterion 8: an archived cash fallback holds, and so does an assignment history that cannot be read",
  anArchivedCashFallbackOrAnUnreadRotationHoldsExtraLanes);
