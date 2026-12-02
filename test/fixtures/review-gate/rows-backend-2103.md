<!-- review-gate -->
### Review gate: Tier 3 — 3 human approvals, including `zedatrix`

**Waiting on:**
- [ ] Cally review of the current commit (the last one was for an older commit)
- [ ] 0/3 human approvals on the current commit
- [ ] Approval from `zedatrix`
- [x] Bot review `Cursor Bugbot` passed
- [x] Bot review `Cursor Security Agent: Security Reviewer` passed

**Why this tier**
- Tier 3: Migration manipulates data: `database/migrations/2026_12_02_183500_clear_zero_goal_amounts_on_employee_recurring_earnings.php`
  - query builder call (DB::table/update/insert/delete)
  - row write or batch iteration (->update/insert/delete/save/chunkById …)
- Tier 2: Touches migrations: `database/migrations/2026_12_02_183500_clear_zero_goal_amounts_on_employee_recurring_earnings.php`
- Tier 1: Changes database-layer code: `app/Models/EmployeeRecurringEarning.php`, `database/factories/EmployeeRecurringEarningFactory.php`

<sub>Evaluated at `00ea366`. Add a `review-tier-override:N` label to raise the tier.</sub>
