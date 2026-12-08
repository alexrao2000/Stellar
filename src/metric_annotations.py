"""Private notes attached to date ranges in Stellar Metrics."""
from datetime import date
from typing import Annotated
from uuid import UUID, uuid4

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, StringConstraints, model_validator

from .calendar_connections import owner
from .postgrest import PostgrestError

router = APIRouter()
Metric = Annotated[str, StringConstraints(pattern=r"^(overview|weight|wake|task-[0-9a-z]{1,32})$")]
Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=600)]
_FIELDS = "id,metric,start_day,end_day,note,version"


class Annotation(BaseModel):
    start_day: date
    end_day: date
    note: Text

    @model_validator(mode="after")
    def ordered_dates(self):
        if self.end_day < self.start_day:
            raise ValueError("The end date must be on or after the start date.")
        return self


class NewAnnotation(Annotation):
    id: UUID
    metric: Metric


class UpdateAnnotation(Annotation):
    version: UUID


def _notes(request: Request):
    from .server import _sb

    user_id = owner(request)
    return _sb().table("metric_annotations"), user_id


@router.get("/api/metrics/annotations")
def list_annotations(metric: Metric, request: Request, response: Response) -> dict:
    table, user_id = _notes(request)
    response.headers["Cache-Control"] = "no-store"
    annotations = []
    while True:
        offset = len(annotations)
        rows = (table.select(_FIELDS).eq("owner_id", user_id).eq("metric", metric)
                .order("start_day.desc,id").range(offset, offset + 249).execute().data)
        annotations.extend(rows)
        if len(rows) < 250:
            return {"annotations": annotations}
        table, _ = _notes(request)


@router.post("/api/metrics/annotations")
def create_annotation(body: NewAnnotation, request: Request, response: Response) -> dict:
    table, user_id = _notes(request)
    response.headers["Cache-Control"] = "no-store"
    fields = body.model_dump(mode="json")
    try:
        rows = table.insert({"owner_id": user_id, **fields}).execute().data
    except PostgrestError as error:
        if '"23505"' not in str(error):
            raise
        lookup, _ = _notes(request)
        rows = lookup.select(_FIELDS).eq("owner_id", user_id).eq("id", str(body.id)).execute().data
        if not rows or any(rows[0].get(key) != value for key, value in fields.items()):
            raise HTTPException(409, "This note changed on another device. Reopen it before editing.") from None
    if not rows:
        raise HTTPException(503, "Could not save this note. Try again.")
    return {key: rows[0][key] for key in _FIELDS.split(",")}


@router.put("/api/metrics/annotations/{annotation_id}")
def update_annotation(annotation_id: UUID, body: UpdateAnnotation, request: Request, response: Response) -> dict:
    table, user_id = _notes(request)
    response.headers["Cache-Control"] = "no-store"
    fields = body.model_dump(mode="json", exclude={"version"})
    rows = (table.update({**fields, "version": str(uuid4())}).eq("owner_id", user_id)
            .eq("id", str(annotation_id)).eq("version", str(body.version)).execute().data)
    if not rows:
        raise HTTPException(409, "This note changed on another device. Reopen it before editing.")
    return {key: rows[0][key] for key in _FIELDS.split(",")}


@router.delete("/api/metrics/annotations/{annotation_id}")
def remove_annotation(annotation_id: UUID, version: UUID, request: Request, response: Response) -> dict:
    table, user_id = _notes(request)
    response.headers["Cache-Control"] = "no-store"
    rows = (table.delete().eq("owner_id", user_id).eq("id", str(annotation_id))
            .eq("version", str(version)).execute().data)
    if not rows:
        raise HTTPException(409, "This note changed on another device. Reopen it before editing.")
    return {"deleted": str(annotation_id)}
