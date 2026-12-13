# SQLite publications

Share descriptors through `typeferry/sqlite`. Keep SQL, database handles and
`node:sqlite` behind `typeferry/sqlite/server`. Validate publication arguments
and restrict rows to the authenticated principal. Group related writes in
`sqlite.transaction()`.

Use `createSqliteLiveView` from the shared entry or `useSqliteLivePublication`
from `typeferry/sqlite/react` for an existing React view. Test that committed
writes refresh the view and rolled-back writes remain invisible.
