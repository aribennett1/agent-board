<!-- review-gate -->
### Review gate: Tier 3 — 3 human approvals, including `zedatrix`

**Waiting on:**
- [ ] 1/3 human approvals on the current commit (`abucurows`)
- [ ] Approval from `zedatrix`
- [x] Cally approved the current commit
- [x] Bot review `Cursor Bugbot` passed
- [x] Bot review `Cursor Security Agent: Security Reviewer` passed

**Why this tier**
- Tier 3: Migration manipulates data: `database/migrations/2026_11_30_120000_relink_job_applications_to_canonical_ssn_holders.php`
  - Eloquent model query
  - row write or batch iteration (->update/insert/delete/save/chunkById …)
- Tier 2: Touches migrations: `database/migrations/2026_11_30_120000_relink_job_applications_to_canonical_ssn_holders.php`
- Tier 1: Changes database-layer code: `app/Models/HiringStageSSNDOBData.php`, `app/Observers/HiringStageSSNDOBDataObserver.php`, `database/seeders/JobListingSeeder.php`

<sub>Evaluated at `36ab76a`. Add a `review-tier-override:N` label to raise the tier.</sub>
