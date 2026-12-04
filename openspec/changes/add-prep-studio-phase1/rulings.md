# Rulings

- R0-2-1: Accepted the service-role-only completion RPC fix without a third R0 round. Reason: execute privileges are revoked from `authenticated`/`anon`, the handler computes SRS state server-side, and the RPC re-checks the session child and revision.
- R0-2-2: Accepted the corrected Guessing Flag capture fix without a third R0 round. Reason: the brief requires all flagged guesses to enter the Mistake Vault, so `SCEN-VAULT-18` now asserts capture.
- R0-ADV-1: Accepted the 6-capability entropy advisory as a human override (`D-1` in proposal.md); the user explicitly requested one Tier 3 change.
- PREP1-1: Protected “review state” includes Mistake Vault mastery status and queue eligibility, not only vocabulary `srs_state`. A household parent may reclassify the root cause (VAULT-05) but a non-null parent status change is rejected. This resolves the apparent VAULT-17/SESS-18 conflict in favor of the explicit trusted-boundary rule.
- PREP1-2: Every stored and submitted SRS state must carry the full frozen `SrsState` shape; a partial object such as `{}` is invalid and rolls back the completion.
- PREP1-3: Completion validates publication and domain: verbal items must be `published` with `item_type` matching the answer domain, and reading questions must belong to a `published` article.
