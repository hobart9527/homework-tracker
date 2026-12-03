# Rulings

- R0-2-1: Accepted the service-role-only completion RPC fix without a third R0 round. Reason: execute privileges are revoked from `authenticated`/`anon`, the handler computes SRS state server-side, and the RPC re-checks the session child and revision.
- R0-2-2: Accepted the corrected Guessing Flag capture fix without a third R0 round. Reason: the brief requires all flagged guesses to enter the Mistake Vault, so `SCEN-VAULT-18` now asserts capture.
- R0-ADV-1: Accepted the 6-capability entropy advisory as a human override (`D-1` in proposal.md); the user explicitly requested one Tier 3 change.
