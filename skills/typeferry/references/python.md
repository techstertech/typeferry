# Python server

Check the installed source revision. The server package uses Python 3.12+
and the `http` extra for Starlette HTTP and WebSocket support. The `ws`
extra alone supplies no dependencies.

Use `namespace`, `method` and `register` from `typeferry.decorators`.
An async instance method receives the server-supplied `ClientNode` before
the input. Validate the payload at runtime. Exercise the registered method
through the application's transport.
