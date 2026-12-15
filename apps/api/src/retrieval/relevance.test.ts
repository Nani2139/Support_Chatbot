import assert from "node:assert/strict";
import { test } from "node:test";
import {
  contentSupportsQuery,
  expandKeywordQuery,
  focusHitsForQuery,
  passesRelevance,
  rareEntities,
  shouldForceNotFound,
} from "./relevance.js";

test("sole and dual gates unchanged", () => {
  assert.equal(passesRelevance(0.63, null, 1), true);
  assert.equal(passesRelevance(0.55, 1, 4), true);
  assert.equal(passesRelevance(0.9, 1, null), false);
  assert.equal(passesRelevance(0.54, 1, 1), false);
  assert.equal(passesRelevance(0.62, null, 1), false);
});

test("soft top-vector gate needs overlap", () => {
  assert.equal(
    passesRelevance(0.592, null, 1, {
      query: "Can an administrator sign in with a text-message one-time code?",
      content: "SMS OTPs, voice calls, and email magic links are strictly prohibited.",
    }),
    true,
  );
  assert.equal(
    passesRelevance(0.592, null, 1, {
      query: "Can an administrator sign in with a text-message one-time code?",
      content: "Hardware Security Module quorum controls for root KEKs.",
    }),
    false,
  );
});

test("keyword expansion adds SMS aliases without dropping the original", () => {
  const expanded = expandKeywordQuery("text-message one-time code for admins");
  assert.match(expanded, /SMS OTPs/);
  assert.match(expanded, /text-message/);
});

test("contentSupportsQuery recognizes SMS family", () => {
  assert.equal(
    contentSupportsQuery("Policy bans SMS OTPs for admins", "text-message one-time code"),
    true,
  );
});

test("entity grounding forces not-found for foreign ids and unpriced MRI", () => {
  const entities = rareEntities("Tele-MANAS and aegis-dfir-vault-worm");
  assert.ok(entities.includes("aegis-dfir-vault-worm"));
  assert.ok(entities.includes("Tele-MANAS"));
  assert.equal(
    shouldForceNotFound("What is Tele-MANAS?", [{ content: "Incident response playbook for AWS root" }]),
    true,
  );
  assert.equal(
    shouldForceNotFound("How much does an MRI of the brain cost?", [
      { content: "Billing and prior authorization for outpatient visits. Fee schedules apply." },
    ]),
    true,
  );
  assert.equal(
    shouldForceNotFound("How much does an MRI of the brain cost?", [
      { content: "NOVACARE portal FAQ without imaging prices" },
      { content: "Prior auth cashless pipeline and claim fees" },
    ]),
    true,
  );
  assert.equal(
    shouldForceNotFound("How much does an MRI of the brain cost?", [
      { content: "Brain MRI list price is INR 4500 for self-pay patients" },
    ]),
    false,
  );
});

test("focusHitsForQuery drops MFA title pages when SMS chunks exist", () => {
  const focused = focusHitsForQuery("text-message one-time code for admins", [
    { content: "Zero Trust Access and MFA Policy Document ID" },
    { content: "SMS OTPs, voice calls, and email magic links are strictly prohibited" },
  ]);
  assert.equal(focused.length, 1);
  assert.match(focused[0]!.content, /SMS OTPs/);
});
