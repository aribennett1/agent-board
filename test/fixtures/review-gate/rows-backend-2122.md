<!-- review-gate -->
### Review gate: Tier 1 — 1 human approval

**Waiting on:**
- [ ] Changes requested by `abucurows`, `alexmglover`
- [ ] 0/1 human approvals on the current commit
- [x] Cally approved the current commit
- [x] Bot review `Cursor Bugbot` passed
- [x] Bot review `Cursor Security Agent: Security Reviewer` passed

**Why this tier**
- Tier 1: Changes database-layer code: `app/Models/EmployeePosition.php`, `app/Models/Traits/HasScopedPermissions.php`, `database/factories/EmployeePositionFactory.php`
- Tier 1: Makes a database call (classifier)
  - `app/Services/EmployeePosition/EmployeePositionGuard.php:41` — assertNotDuplicate runs an EmployeePosition exists query for overlapping copies of the same position; the new saving hook in EmployeePosition calls it.
  - `app/Services/EmployeePosition/EmployeePositionGuard.php:75` — assertSitesRemovable looks up upcoming, not-cancelled employee shifts at the removed sites; syncCompanySites now calls it.
  - `app/Http/Requests/Employee/PositionsAndPay/UpdatePositionRequest.php:69` — The new authorize reads the position's current company sites from the pivot table and loads employeeCompany-company.
  - `app/Models/Employee.php:239` — lockForScheduleChange runs SELECT ... FOR UPDATE on the employee row; the change adds calls to it in cancelScheduledDeactivation and addSecondaryPositionToEmployee.

<sub>Evaluated at `c3ac645`. Add a `review-tier-override:N` label to raise the tier.</sub>
