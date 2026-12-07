# Recommended Deployment / Load Balancing

**This is the target Stage-2 topology from the scaling roadmap — not what's currently live.** Today's deployment is a single Render free-tier instance with no load balancer, no Redis, and in-memory data that's wiped on every restart.

```mermaid
flowchart LR
    subgraph EDGE["🌍 Edge"]
        CDN["Vercel<br>static + edge cache · global"]
    end

    subgraph APPTIER["⚙️ App Tier (autoscaled)"]
        LB["Load Balancer<br>round-robin · :443"]
        API["Backend API ×3 replicas<br>express-api v1.0<br>ws-device-bridge v1.0"]
    end

    subgraph DATATIER["🗄️ Data Tier"]
        FIRESTORE["🔥 Cloud Firestore<br>shared bottleneck · 1 write/sec/doc"]
        REDIS["Redis<br>session + cache · v7"]
    end

    CDN -->|HTTPS:443| LB
    LB -->|HTTP:5050| API
    API ==>|HTTPS:443| FIRESTORE
    API -->|TLS:6379| REDIS
```

**Bold arrow — the remaining bottleneck:** even after adding a load balancer, 3 autoscaled replicas, and Redis, every replica still funnels through the same Cloud Firestore project, which caps out at roughly 1 write/second **per document** and ~10,000 writes/second per database. Getting past this ceiling (Stage 3+ of the scaling roadmap) means sharding the hottest collections onto a database built for that write volume, or introducing a message queue in front of Firestore for burst absorption.

See `SECURITY_AND_SCALING_AUDIT_2026-12-07.md` (local, not committed) for the full staged roadmap this diagram is one checkpoint of.
