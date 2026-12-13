from pydantic import BaseModel, Field


class TranscriptEvent(BaseModel):
    session_id: str
    agent_id: str = "default"
    event_type: str
    event_data: dict


class TranscriptBatchEvent(BaseModel):
    event_id: str | None = Field(default=None, max_length=200)
    event_type: str = Field(max_length=100)
    event_data: dict


class TranscriptBatch(BaseModel):
    session_id: str = Field(max_length=200)
    agent_id: str = Field(default="default", max_length=100)
    events: list[TranscriptBatchEvent] = Field(max_length=500)


class TranscriptResponse(BaseModel):
    id: str
    session_id: str
    sequence_num: int
    event_type: str
    event_data: dict
    created_at: str
