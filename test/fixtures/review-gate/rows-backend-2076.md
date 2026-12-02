<!-- review-gate -->
### Review gate: Tier 1 — 1 human approval

**Waiting on:**
- [ ] Changes requested by `vladutdb`
- [ ] Cally review of the current commit (the last one was for an older commit)
- [ ] 0/1 human approvals on the current commit
- [x] Bot review `Cursor Bugbot` passed
- [x] Bot review `Cursor Security Agent: Security Reviewer` passed

**Why this tier**
- Tier 1: Makes a database call (classifier)
  - `app/Services/Schedules/SuspensionOverlapChecker.php:86` — New checker runs an EmployeeSuspension query -first to find a later suspension on the same day. Both the form requests and the controller call this checker.
  - `app/Http/Controllers/Api/Employees/SuspensionsController.php:118` — store now takes the employee schedule lock inside the transaction. It then refreshes the EmployeeCompany and checks it again for overlap problems.
  - `app/Http/Controllers/Api/Employees/SuspensionsController.php:421` — cancel now calls the new undoStartedSuspension when the suspension started today. That method gives the employee back their shifts and resumes their rotations.
  - `app/Services/Schedules/LifecycleScheduleService.php:199` — Changes the condition in the EmployeeShift query that decides which shifts are given back. With no end_date, every cancelled shift that hasn't started yet is now selected.

<sub>Evaluated at `7785ba0`. Add a `review-tier-override:N` label to raise the tier.</sub>
