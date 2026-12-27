import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_KNOWLEDGE_BUDGET_CHARS } from "#src/lib/learnings.js";
import { loadInjectableSkills, observeSkillSelection } from "#src/lib/skill-workshop.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T17144 criterion 4: implement tasks select the smallest-complete-change skill unless withheld", () => {
  const name = "smallest-complete-change";
  const skills = loadInjectableSkills(join(REPO_ROOT, ".claude", "skills"));
  const skill = skills.find((candidate) => candidate.name === name);
  assert.ok(skill, `expected the approved ${name} skill`);
  assert.deepEqual(skill.appliesTo, ["implement"]);

  const offered = observeSkillSelection(skills, "implement", DEFAULT_KNOWLEDGE_BUDGET_CHARS, undefined, () => false);
  assert.ok(offered.observation.selected_names.includes(name));

  const withheld = observeSkillSelection(skills, "implement", DEFAULT_KNOWLEDGE_BUDGET_CHARS, undefined,
    (skillName) => skillName === name);
  assert.deepEqual(withheld.observation.withheld_names, [name]);
  assert.ok(!withheld.observation.selected_names.includes(name));
});
