# Local in-memory collections

Use `LocalCollection` from `typeferry/minimongo`. Treat results as immutable.
Apply changes through collection methods. Observe the relevant cursor and
dispose subscriptions when the view closes.

Local mutations stay in memory. Persistence and synchronization need explicit
application logic. Test a document entering and leaving a filtered result.
