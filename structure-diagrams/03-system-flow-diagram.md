# System / Data Flow

The closed-loop irrigation story: field sensors feed the synergy engine, which hands a recommendation to the farmer, who approves it before any valve actually moves.

```mermaid
flowchart TD
    subgraph HW["🌐 Field Hardware"]
        SENS["Field Sensors<br>FDR probes + leaf scan"]
        VALVE["Solenoid Valve<br>bi-stable latch"]
    end

    subgraph CLD["⚙️ Cloud Backend"]
        INGEST["Sensor Ingest<br>telemetryIngest"]
        SYN["🔥 Synergy Engine<br>leaf stress + soil deficit"]
        CMD["Valve Command Service<br>lifecycle + ack"]
    end

    subgraph APP["📱 Mobile App"]
        CARD["Smart Action Card<br>one-tap approval"]
    end

    subgraph FARMER["🧑‍🌾 Farm Owner"]
        REVIEW["Review & Approve<br>accept or decline"]
    end

    SENS -->|telemetry webhook| INGEST
    INGEST --> SYN
    SYN ==>|recommendation| CARD
    CARD --> REVIEW
    REVIEW -.->|approved, triggers| CMD
    CMD -->|"WS VALVE_COMMAND"| VALVE
```

**Primary flow:** Synergy Engine ⇒ Smart Action Card (bold arrow) — the one recommendation that actually crosses from an automated decision into a human approval step.
**Dashed:** the farmer's approval, which is the only thing allowed to trigger physical actuation.
