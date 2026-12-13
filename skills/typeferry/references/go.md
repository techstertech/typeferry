# Go server

Follow the pinned module revision. Use `runtime` for typed handlers and
`authoring.Group` for namespaced declarations. Mount `httptransport` and
`websocket` on the application-owned HTTP server. Check origin settings
for both transports.

Honor context cancellation and close application resources after callbacks
finish. Test the registered method through the relevant adapter with
`go test` scoped to affected packages.
