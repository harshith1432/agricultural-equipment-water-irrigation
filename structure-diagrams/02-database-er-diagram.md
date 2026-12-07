# Database (Firestore) Data Model

Firestore is NoSQL, so this is an entity-relationship view (collections + document references), not a SQL schema — `farms` is the tenant aggregate root everything else hangs off.

```mermaid
erDiagram
    FARMS ||--o{ PLOTS : has
    FARMS ||--o{ USERS : "member of"
    PLOTS ||--o{ COMMANDS : issues
    PLOTS ||--o{ DEVICES : "assigned to"
    PLOTS ||--o{ IRRIGATION_LOGS : logs

    FARMS {
        uuid id PK
        text name
        uuid ownerId FK
        text region
        timestamp createdAt
    }
    PLOTS {
        uuid id PK
        uuid farmId FK
        enum cropProfile
        number valveCount
    }
    COMMANDS {
        uuid id PK
        uuid plotId FK
        enum action
        enum status
        timestamp expiresAt
    }
    DEVICES {
        uuid id PK
        uuid plotId FK
        text authTokenHash
        enum status
    }
    IRRIGATION_LOGS {
        uuid id PK
        uuid plotId FK
        number litersDelivered
        timestamp loggedAt
    }
    USERS {
        text uid PK
        text email
        enum role
        array farmIds
    }
```

**Not pictured** (singleton / session collections, no entity relationships): `platformConfig` (holds the hashed admin credentials, one document) and `adminSessions` (per-login admin web session tokens, expires after 24h).

**Note:** `commands` and `irrigationLogs` are append-only from the client's perspective — Firestore security rules deny direct client writes/updates/deletes; only the backend's Admin SDK and Cloud Functions can write them.
