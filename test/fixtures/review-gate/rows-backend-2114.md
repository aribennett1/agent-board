<!-- review-gate -->
### Review gate: Tier 1 — 1 human approval

**Waiting on:**
- [ ] 0/1 human approvals on the current commit
- [x] Cally approved the current commit
- [x] Bot review `Cursor Bugbot` passed
- [x] Bot review `Cursor Security Agent: Security Reviewer` passed

**Why this tier**
- Tier 1: Makes a database call (classifier)
  - `app/Services/PolicyEligibility/PolicyAssignmentEligibilityEngine.php:77` — The whereHas filter on the eligible-employees Eloquent query changes from activeOrPending to status = ACTIVE, which changes which employees the query returns.
  - `app/Services/PolicyEligibility/PolicyAssignmentService.php:87` — The new activeFirstError lazily loads the currentPrimaryHistory and employeeCompany relationships, which are database reads. The Store and Update form requests call it during validation.
  - `app/Models/Employee.php:421` — currentPrimaryHistory is a HasOne Eloquent relationship to PrimaryCompanyAndPositionHistory with a current scope, so accessing it queries the database.

<sub>Evaluated at `7d6a302`. Add a `review-tier-override:N` label to raise the tier.</sub>
