# HRDB pilot: guide for EDs

This guide covers the HRDB contact database for FORESE, SVCE. Thank you for testing it. You can only reach it once the Admins tell you it is live: until then **there is no pilot site**, and the address below is a placeholder.

## 1. Signing in

1. Open **https://&lt;pilot address&gt;** in Chrome, Edge or Firefox on a laptop. The pilot is not tested on phones.
2. Click **Sign in with Google** and choose your **@svce.ac.in** account. Personal Gmail accounts are refused.
3. If you see "Access not granted", your account is not on the approved list or is inactive. Contact an Admin. Do not create another account.
4. Click **Sign out** when you are done on a shared computer.
   - You are signed out automatically after **2 hours** without activity, and after **12 hours** in any case.
   - Signing out ends that session on the server, not just in the browser.

**Never share your Google sign-in.** Every change is recorded under the person who made it.

## 2. What you can see and do

| You can | You cannot |
|---|---|
| See and edit your own contacts and those of the members of **your team** | See other teams' contacts. They do not appear anywhere, and a link to one shows "not found". |
| Add contacts for yourself or a member of your team | Add a contact whose phone or email is already in HRDB, in any team. It shows "already in HRDB", never whose it is. |
| Bulk upload a CSV for yourself or a team member | Set or clear **Blacklisted**. Only Admins can; ask one. |
| Move selected contacts to another member of your team (transfer) | Move contacts to another team, or hand over *all* of someone's contacts. These are Admin actions; ask an Admin. |
| Export your team's contacts as CSV | Export other teams |
| Delete a contact of your team (it is kept and can be restored by an Admin) | Delete a Blacklisted contact, or restore a deleted one (Admin) |

Members of your team see only their own contacts. They cannot delete, transfer or export.

## 3. Bulk upload (CSV)

1. Go to **Upload** and click **Download template**. The template is the header row only:
   `hr_name, phone, email, company, interview_mode, hr_count, transport, internship, address`
2. Fill one contact per row in Excel or Google Sheets, then save or download it **as CSV (UTF-8)**.
   - **Required:** `hr_name`, `phone`, `company`.
   - **phone:** an Indian mobile or landline, **10 digits** after removing spaces, dashes and a leading `+91`, `91` or `0`. For example `98765 43210` and `+91-98765-43210` are the same number.
   - **email:** optional, but must be a valid address if given.
   - **interview_mode:** `Online`, `Offline` or empty.
   - **transport:** `None`, `Own`, `Required` or empty (empty means `None`).
   - **internship:** `Yes` or `No` (empty means No).
   - **hr_count:** a whole number from 1 to 10,000 (empty means 1).
   - Common other header names are accepted, for example `Name`, `Mobile`, `Company Name` or `Email ID`. Extra columns are ignored and listed on the preview.
3. Choose **who the contacts are for** (you or a team member), choose the file, and click **Preview**. Nothing is saved yet. Each row shows as:
   - **New:** will be added.
   - **Duplicate:** the phone or email is already in HRDB, or appears twice in the file. It is skipped.
   - **Invalid:** the reason is shown; fix the row in your sheet and upload again.
4. Click **Confirm import**. All the New rows are added together, or none are if anything goes wrong.
   - If your connection drops, click Confirm again. The same import is never added twice.
   - If the file was changed after the preview, you must preview again.
5. **Limits:** 5,000 rows per file, and 30 previews or imports per person per 10 minutes.

**During the pilot, use only the synthetic (made-up) test file the Admins give you until they say real data may be loaded.**

## 4. Transfers

1. In **Contacts**, tick the contacts, choose **Transfer**, pick the team member, and add a reason if asked.
2. A preview shows exactly what will move. **Confirm** moves all of them or none.
3. If someone changed any of those contacts in the meantime, the transfer is refused and nothing moves. Re-select and try again.

Status, notes and follow-up dates move with the contact. Every transfer is recorded.

**Someone leaving the team ("handover"):** ask an Admin. The Admin moves *all* of that person's contacts to one person in a single recorded step, optionally deactivating the leaver at the same time. A plain deactivation of someone who still owns contacts (deleted ones included) is refused: HRDB says the person owns contacts and offers the handover instead.

## 5. Export

**Export** downloads your team's contacts as a CSV file.

- Deleted contacts are never included.
- The file contains personal phone numbers and emails. Keep it on your own device, do not forward it, and delete it when you are done.

## 6. Editing, status, blacklist, delete

- **Edit** changes contact details; duplicates are re-checked.
- **Status** changes are recorded with who and when; you can add a note and a follow-up date.
- **Blacklisted** (do not contact) can only be set by an Admin.
- **Delete** hides the contact from everyone and frees its phone and email. Only an Admin can restore it. A restore is refused if another active contact now has the same phone or email.

## 7. Known limitations of the pilot

- **Deactivating a person who still owns contacts** is refused (decision Q-15, 14 Dec 2026). The Admin uses **handover** with "deactivate", which moves all of their contacts, deleted ones included, and deactivates them in one step. A handover moves at most 2,000 contacts at once; for anyone with more, the Admin first moves some with a selected transfer.
- **The HR pitch** can be changed only by an Admin (decision 14 Dec 2026). EDs and Members can read it.
- **Restoring a deleted contact whose owner has left** fails with "owner inactive". The Admin can restore it to another person only through the API for now; there is no screen for it yet.
- **Dropdown values** (interview mode `Online`/`Offline`; transport `None`/`Own`/`Required`) were set by the developers. Tell us if your team uses other values.
- **Laptop browsers only;** phones are untested.
- **Google Sheets links** cannot be imported directly. Download the sheet as CSV first.
- **This is a pilot.** The data is backed up nightly, but please report anything odd straight away.

## 8. Feedback and bugs

Report to the HRDB Admins (the FORESE HR leads) in the pilot channel or by email. For each problem, send:

1. **What you were doing** (page and button), and **when** (date and time).
2. **What you expected**, and **what happened**: the exact message, or a screenshot **with phone numbers and emails covered**.
3. Whether it happens again if you retry.

**Never paste real contact details, CSV files with real data, or your Google sign-in into a bug report.**

Urgent problems are: you see another team's contact, or a contact is lost, or someone else's change shows under your name. **Stop using HRDB** and tell an Admin straight away.
