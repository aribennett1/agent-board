<!-- review-gate -->
### Review gate: Tier 1 — 1 human approval

**Requirements met.**
- [x] Cally approved the current commit
- [x] 1/1 human approvals on the current commit (`vladutdb`)
- [x] Bot review `Cursor Bugbot` passed
- [x] Bot review `Cursor Security Agent: Security Reviewer` passed

**Why this tier**
- Tier 1: Makes a database call (classifier)
  - `app/Http/Controllers/Api/Employees/SuspensionsController.php:301` — The new pay check throws a ValidationException inside the DB transaction, after the employee lock and refresh, which stops the suspension update from being written.
  - `app/Http/Controllers/Api/Employees/SuspensionsController.php:319` — This is the $suspension-save write. Whether it runs now depends on the new suspensionPayProblem check, along with the history, notice and delete writes that follow it.
  - `app/Http/Requests/Employee/UpdateSuspensionRequest.php:241` — The new validator-after check adds a should_suspend_pay error that rejects the update request before the controller's transaction runs.
  - `app/Http/Requests/Employee/UpdateSuspensionRequest.php:280` — suspensionPayProblem only compares request values with attributes already loaded on the model, which are plain casts in EmployeeSuspension.php lines 81-84. It runs no query itself, but its result decides whether the write happens.

<sub>Evaluated at `e7290ed`. Add a `review-tier-override:N` label to raise the tier.</sub>
