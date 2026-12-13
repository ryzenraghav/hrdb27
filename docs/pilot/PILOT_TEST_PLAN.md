# HRDB pilot: end-to-end test plan (Stage 8, Phase 6)

**When:** on the deployed site, after the seed and both Admins' first sign-ins.

**Data:** **synthetic contacts only.** The test CSVs use made-up names, `9000000xxx` phone numbers and `@example.org` emails (`docs/pilot/synthetic_contacts_*.csv`). Real student or HR data is loaded only after every row below is PASS.

**Who:** at least two EDs (call them ED-A and ED-B, from different teams), one member of ED-A's team (M-A1), and both Admins.

**Record:** for each test, the date, the tester, and PASS or FAIL with what was seen. Never include real personal data in the results.

| # | Test | Steps | Expected | Result |
|---|---|---|---|---|
| 1 | Google sign-in and logout | Each tester signs in with their own @svce.ac.in account; one tries a personal Gmail; sign out; press Back | svce accounts land on their dashboard. Gmail gets "Access not granted". After logout, Back shows the sign-in page, and the session cookie is gone (DevTools > Application). | |
| 2 | Team-specific access | ED-A adds synthetic contact X. ED-B searches for X's phone and opens X's URL directly. M-A1 lists contacts. | ED-B: X is not in any list, and its URL is "not found". M-A1 sees only M-A1's own contacts. | |
| 3 | CSV template download | ED-A clicks Download template | The file has exactly the header `hr_name,phone,email,company,interview_mode,hr_count,transport,internship,address` and no data rows | |
| 4 | Bulk upload and preview | ED-A previews `synthetic_contacts_valid.csv` (50 rows) for M-A1 | 50 New, 0 Invalid, 0 Duplicate. Nothing is saved before Confirm (the list is unchanged). | |
| 5 | Duplicate and invalid rows | **After test 6**, preview `synthetic_contacts_mixed.csv` (11 rows) | Each bad row shows its reason (missing phone, short phone, bad email, unknown transport). Rows repeating a phone inside the file, or already in HRDB, show "Duplicate" without naming the owner. Checked with the import parser on 2026-12-13: 6 invalid, 1 duplicate in the file, 4 rows that pass the file checks; of those 4, line 11 (`9000000001`) must then show as a duplicate of the imported valid file, so **3 New**. | |
| 6 | Atomic import and idempotent retry | Confirm the valid file; click Confirm a second time (or reload and confirm again with the same preview) | 50 added once. The retry adds 0 and reports the earlier import. Count in Contacts: +50 exactly. | |
| 7 | Bulk transfer | ED-A selects 5 of M-A1's synthetic contacts and transfers them to M-A2; then repeats with a contact edited by someone in between | 5 move, keeping status and follow-up. The stale transfer is refused (`transfer_stale`) and nothing moves. Audit log has one `transfer` entry. | |
| 8 | ED handover | An Admin hands over all of M-A2's contacts to M-A1, with a reason | All move in one step. M-A2 owns 0. Audit log has `handover`. (EDs cannot hand over; the ED's Handover button must be absent or refused.) | |
| 9 | CSV export | ED-A exports; ED-B exports; M-A1 tries to export | ED-A's file has only team A's live contacts, and no deleted ones. ED-B's has only team B's. M-A1 is refused. Spreadsheet formulas such as `=1+1` in a name are exported as text. | |
| 10 | Edit, blacklist, delete, restore | ED-A edits a contact (changing its phone to an existing one is refused); ED-A tries to set Blacklisted (refused); Admin sets Blacklisted; ED-A tries to delete it (refused); ED-A deletes another contact; Admin restores it | Each refusal shows its message. The deleted contact disappears for everyone. The restored contact is back with its history. A restore that conflicts with an active duplicate is refused. | |
| 11 | Audit logging | Admin opens the Audit log | Entries for imports, the transfer, the handover, exports, the deletion, the restore and the blacklist status, each with the right actor and time. No contact phone numbers or emails appear. | |
| 12 | Admin replacement | Only with both Admins present and the owner's explicit approval, using a replacement account the owner names (no invented people; skip and mark NOT RUN if none): Admin 1 replaces Admin 2, then the change is reversed the same way | Exactly two active Admins before and after. The replaced Admin's session ends. Replacing with someone who owns contacts is refused (`replacement_owns_contacts`). | |

**After the tests:**

- An Admin deletes the synthetic contacts. Deletion is soft: the rows stay hidden, with their history, and their phone numbers and emails are freed.
- Record the results in the Stage 8 report.
- Only then may real contact data be uploaded.
