# Night Watch

Dependency-free Node.js implementation of the Byte City Night Watch challenge.

Run the service with:

```powershell
node src/server.js
```

It serves `GET /health` and `POST /decide` on port 3000 by default. Set `PORT` to use another port.

Run the local checks with:

```powershell
node --test
```

The tests replay the provided Night 0 fixture exactly and cover ordered buffering, duplicate-response replay, payload mismatches, and gap-timeout handling.
