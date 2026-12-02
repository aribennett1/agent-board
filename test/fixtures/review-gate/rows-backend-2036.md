<!-- review-gate -->
### Review gate: Tier 2 — 2 human approvals

**Waiting on:**
- [ ] 0/2 human approvals on the current commit
- [x] Cally approved the current commit
- [x] Bot review `Cursor Bugbot` passed
- [x] Bot review `Cursor Security Agent: Security Reviewer` passed

**Why this tier**
- Tier 2: Touches migrations: `database/migrations/2026_11_29_180000_make_time_off_request_id_nullable_on_time_offs.php`
- Tier 1: Changes database-layer code: `app/Models/TimeOff.php`
- Tier 1: Makes a database call (classifier)
  - `app/Services/TimeOff/MissingPaidTimeOffService.php:73` — The new record method opens a DB::transaction, and inside it queries EmployeePosition with eager loads via findOrFail lines 75-77.
  - `app/Services/TimeOff/MissingPaidTimeOffService.php:91` — It locks the timecard row through TimecardLockOrder::lockOne, then placeOnTimecard creates entries, labeled earning codes and notes, and dispatches EvaluateTimecardPolicyJob.
  - `app/Services/TimeOff/MissingPaidTimeOffService.php:89` — recordBankedTimeOff loads AccrualBank rows and calls TimeOffWriter::createScheduledTimeOff, which now skips the TimeOffRequest lock when there is no request and debits bank ledgers.
  - `app/Http/Requests/Timecard/StoreMissingPaidTimeOffRequest.php:141` — The new form request uses company-scoped validation rules and Rule::exists on earning_pay_codes, and its after-validation hook queries EmployeePosition, AccrualBank, EarningPayCode and CompanyShift.
  - `database/migrations/2026_11_29_180000_make_time_off_request_id_nullable_on_time_offs.php:19` — The migration changes the time_offs.time_off_request_id column to nullable.

<sub>Evaluated at `816ca30`. Add a `review-tier-override:N` label to raise the tier.</sub>
