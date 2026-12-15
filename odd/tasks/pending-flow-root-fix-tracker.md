# Pending flow root-fix chain

Issue: #359. Strategy: feature-branch chain. This tracker is draft/no-merge until every child is independently reviewed and integrated.

## Chain

```text
main
└── feat/pending-flow-root-fix (tracker) 📍
    └── feat/pending-warehouse-confirmation — prevent phantom readiness
        └── next child — target selected missing item
            └── next child — keep warehouse lifecycle coherent
```

## Delivery boundaries

1. `09517377` — require explicit warehouse confirmation before invoice readiness; approved high-risk review.
2. Target the exact `missingItemId` selected from Abastecimiento and preserve transactional rollback.
3. Keep `EN_BODEGA` visible, preserve terminal cleanup, and add legacy-stock diagnostics/remediation guidance.

## Verification

Each child carries its own tests, rollback scope, native review outcome, and production verification. The tracker itself contains no runtime change.
