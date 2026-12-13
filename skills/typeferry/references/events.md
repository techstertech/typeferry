# Events and channels

Register the event with `server.addEvent`. Share the event name and payload
type. For restricted resources, require authentication and authorize the
channel in `shouldSubscribe`. If access can change mid-session, use
`revalidateOnDelivery: true` with a current access check. A failed delivery check removes
that event/channel membership. Subscribe again after access returns.

After a successful write, call `server.channel(ownerId).emit(event, payload)`.
Derive the owner on the server. Refresh authoritative data on notification
and reconnect. Test denied subscriptions and revocation while connected.
