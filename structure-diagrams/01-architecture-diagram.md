# System Architecture

Mobile/web clients, the Express backend, Google Cloud services, and the ESP32 field hardware. Redis is marked as planned (Stage 2 of the scaling roadmap) — not yet deployed.

```mermaid
flowchart LR
    CLIENT["📱 Client Apps<br>Capacitor APK + Vercel PWA"]
    REDIS["🧰 Redis <i>(planned · Stage 2)</i><br>session + rate-limit cache"]
    BACKEND["⚙️ Backend API<br>Express on Render (free tier)"]
    ESP32["🌐 ESP32 Device Fleet<br>valve · soil · environment sensors"]

    subgraph GCLOUD["☁️ Google Cloud"]
        AUTH["🔐 Firebase Auth<br>Google OAuth + ID tokens"]
        FIRESTORE["🔥 Cloud Firestore<br>farms / plots / commands"]
        FUNCTIONS["λ Cloud Functions<br>telemetry + valve bridge"]
    end

    CLIENT -->|HTTPS / REST| BACKEND
    CLIENT -->|login| AUTH
    REDIS -.->|planned cache| BACKEND
    ESP32 ==>|"WS /ws/device"| BACKEND
    ESP32 -->|HTTPS ingest| FUNCTIONS
    BACKEND -->|Admin SDK| FIRESTORE
    BACKEND -->|verify token| AUTH
    FIRESTORE -.->|Firestore trigger| FUNCTIONS
```

**Primary flow:** ESP32 Device Fleet ⇒ Backend API (bold arrow) — the physical valve-control path that the security audit focused on.
**Planned / dashed:** Redis caching layer and Firestore-triggered Cloud Functions.
