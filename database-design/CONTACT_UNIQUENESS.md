# HRDB — Contact Uniqueness Policy

**Status: decision required (Q-44).** This document lays out the policy options side by side so the choice is explicit, not silent.

## 1. What the specification says

Quoted from the spec (short excerpts):
- Data model, `contacts` notes: cleaned phone and email are "unique across HRDB (first come, first served)".
- Duplicate rule: two contacts are the same "when their phone number (or email) matches after cleanup".
- The database "blocks the second copy, so even two uploads at the same second cannot both keep it".
- Global blacklist: "the duplicate check stops anyone adding them again".
- Open questions page: "Decided: on a duplicate, the uploader sees only 'already in HRDB', not who owns it."

So the spec already **chose global uniqueness on phone OR email**. The current design (`SCHEMA.md` §4) implements exactly that. The options below are presented because you asked for the consequences of each, not because the spec is ambiguous on the main rule. The spec *is* silent on edge cases (§4).

## 2. The options

### Option A — Global uniqueness (spec; current design)
One cleaned phone and one cleaned email can exist on **one** non-deleted contact in the whole of HRDB.

| Aspect | Consequence |
|---|---|
| Purpose served | No two students ever call the same HR. First come, first served across all teams, which is what the spec describes. |
| Enforcement | Two partial unique indexes. Race-proof at the database level, with no application logic needed. |
| Blacklist | Works automatically: the blacklisted contact keeps its phone/email reserved, so it can't be re-added. |
| Team moves | No conflicts when contacts or members move between teams (uniqueness doesn't depend on team). |
| Privacy | Any user can learn that *some* HRDB user has a number ("already in HRDB"), but nothing more. Rate limit advised (Q-27). |
| Generic contact points | A shared switchboard number or `hr@company.com` can belong to only one contact. A second HR at the same company needs a different phone/email (Q-6). |
| Statistics | Each HR is counted once, so team and global totals are honest. |

**Sub-variants (all still global):**

| Variant | Rule | Gains | Loses |
|---|---|---|---|
| A1 (spec) | phone unique **and** email unique | Strongest de-duplication | Generic emails block a second HR |
| A2 | phone unique, email not unique | Generic emails no longer block | Same HR entered with a different phone format that cleaning misses + same email → duplicate slips in |
| A3 | A1, but a list of generic email prefixes (`hr@`, `careers@`, `info@`, `jobs@`…) is exempt from email uniqueness | Keeps A1's protection for personal emails | A maintained list; judgment calls on what's "generic" |

### Option B — Uniqueness per team
The same HR may exist once **per team** (Team 1 and Team 3 may each have it).

| Aspect | Consequence |
|---|---|
| Purpose served | Two teams can call the same HR. This contradicts the spec's "unique across HRDB". |
| Enforcement | Needs `team_id` **stored on contacts** to build `UNIQUE (team_id, phone_normalized)`. That reintroduces the copied team field the spec removed ("never goes out of sync"), plus a trigger to rewrite contacts whenever a member changes team. The alternative is a trigger-based check with table locks, which is slower and harder to get right. |
| Team moves | A cross-team reassign or member team change can collide (the HR already exists in the destination team). Each move must then be blocked or must merge contacts. |
| Blacklist | No longer automatic. It needs a separate global blacklist table checked on every insert, because a blacklisted HR in Team 1 would otherwise be addable in Team 2. |
| Privacy | The duplicate oracle is limited to one's own team (weaker leak). |
| Statistics | The global count double-counts HRs, so the Admin team graph overstates reach. |

### Option C — Shared HR contacts (one HR, many owners)
Duplicates are allowed. Either (C1) separate contact rows per owner with a warning, or (C2) an `hr_people` table (globally unique person) plus `contact_assignments` (one row per owner, each with its own status and history).

| Aspect | Consequence |
|---|---|
| Purpose served | Collaboration on the same HR. This contradicts first come, first served. |
| Enforcement | C1: no database guarantee at all (the spec's "database blocks the second copy" is dropped). C2: a large schema change, because status, follow-up and history move to the assignment level, and every screen changes. |
| Blacklist | Must live on `hr_people` (C2), or be checked by phone/email lookups (C1). |
| Privacy | If owners can see each other, the spec's "never who owns it" no longer holds. If they can't, they unknowingly call the same HR. |
| Statistics | Need "HRs reached" vs "assignments", so the graphs must be redefined. |

### Option D — Soft rule (warn, allow override)
Duplicates are flagged, and an ED/Admin may approve a second copy.

| Aspect | Consequence |
|---|---|
| Enforcement | The database can't block, so the guarantee becomes "the app warns". Concurrency races come back. |
| Workflow | Needs an override/approval flow that the spec doesn't describe. |

## 3. Comparison

| | A (global) | B (per team) | C (shared) | D (soft) |
|---|---|---|---|---|
| Matches spec | **Yes** | No | No | No |
| Race-proof in DB | Yes | Only with copied `team_id` | C2 yes for people, no for assignments | No |
| Schema change from current | None | Medium | Large | Medium |
| Blacklist "can't add again" | Automatic | Extra table | Extra work | Extra work |
| Risk of two students calling one HR | None | Across teams | By design | When overridden |

**Recommendation: Option A1 (the spec's rule, already designed).** Settle the edge cases below. Choose A3 only if generic company emails turn out to be common in your real data. Checking last year's data would tell you.

## 4. Edge cases (needed whatever the option)

| Case | Question | Recommendation |
|---|---|---|
| Deleted contacts | Do they keep their phone/email reserved? (Q-5) | No: uniqueness counts only non-deleted contacts. Blacklisted contacts can't be deleted (Q-4), so they stay reserved. |
| Cleaning rules | Which phone formats normalize to the same number? (Q-7, Q-8) | 10-digit rule in Q-7. Lowercase/trim for email. |
| Restoring a deleted contact | Its phone/email may have been re-added meanwhile | Restore fails with "already in HRDB". |
| Editing phone/email | The new value is checked again (spec) | Same unique indexes; same neutral message. |
| Multiple phones per HR | Spec has one phone field | Out of scope. A second number can't be stored, so it isn't checked. |
| Near-duplicates | Same HR, different number/email | Not catchable by a unique rule. This is the Duplicate finder (Could, Phase 4, Q-55). |
| Duplicate message when the existing contact is the caller's *own* | E.g. a retried form submit | May say "already in your list". This reveals no other owner, which is consistent with the spec's rule. Optional, Q-44b. |

## 5. Decision needed

- **Q-44:** Approve Option A1 (global, phone and email) as the uniqueness policy, or choose A2, A3, B, C or D.
- **Q-44b:** May the duplicate message distinguish "already in your list" from "already in HRDB"?
- Related: Q-4, Q-5, Q-6, Q-7, Q-8, Q-55.
