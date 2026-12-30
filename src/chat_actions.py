"""Reviewed calendar, planning, and metric changes use the existing app APIs.

Only the requested fields are applied. Calendar and annotation versions come
from live reads, and connected calendars continue to enforce their write scopes.
"""
from datetime import date, datetime
import json
from typing import Annotated, Literal
from uuid import UUID, uuid4

from fastapi import HTTPException, Request, Response
from pydantic import AwareDatetime, BaseModel, Field, StringConstraints, field_serializer, model_validator

from . import calendar_connections as connected, calendar_schedule as calendar, metric_annotations as metrics, task_planning as planning

Title = Annotated[str, StringConstraints(min_length=1, max_length=160, strip_whitespace=True)]


class ExplicitFields(BaseModel):
    @model_validator(mode='after')
    def has_edits(self):
        if not self.model_fields_set:
            raise ValueError('Specify at least one field to change.')
        return self


class CalendarDestination(BaseModel):
    connection_id: UUID
    calendar_id: str = Field(min_length=1, max_length=1024)
    label: Title


class CalendarCreate(BaseModel):
    kind: Literal['calendar_create']
    id: UUID | None = None
    title: Title
    starts_at: AwareDatetime
    ends_at: AwareDatetime
    notes: str = Field('', max_length=2000)
    all_day: bool = False
    destination: CalendarDestination | None = Field(None, description='Omit to save in Stellar; select a writable connected calendar only if requested.')

    @model_validator(mode='after')
    def validate_interval(self):
        calendar.CalendarEvent(title=self.title, starts_at=self.starts_at, ends_at=self.ends_at, all_day=self.all_day)
        if self.all_day and any(moment.time() != datetime.min.time() for moment in (self.starts_at, self.ends_at)):
            raise ValueError('All-day events begin and end at local midnight.')
        return self


class CalendarTarget(BaseModel):
    event_id: str = Field(min_length=1, max_length=4096)
    title: Title
    day: date = Field(description='Original local date of the event from the calendar read.')
    version: str = Field(min_length=1, max_length=1000)
    source: str | None = None
    calendar_label: str | None = None
    has_guests: bool = False


class CalendarEdits(ExplicitFields):
    title: Title | None = None
    starts_at: AwareDatetime | None = None
    ends_at: AwareDatetime | None = None
    notes: str | None = Field(None, max_length=2000)
    all_day: bool | None = None

    @model_validator(mode='after')
    def non_null_edits(self):
        if any(getattr(self, key) is None for key in self.model_fields_set):
            raise ValueError('Calendar edits require concrete values.')
        return self


class CalendarEdit(CalendarTarget):
    kind: Literal['calendar_edit']
    changes: CalendarEdits

    @field_serializer('changes')
    def changes_only(self, changes):
        return changes.model_dump(mode='json', exclude_unset=True)


class CalendarRemove(CalendarTarget):
    kind: Literal['calendar_remove']


class MetricNoteCreate(metrics.Annotation):
    kind: Literal['metric_note_create']
    id: UUID | None = None
    metric: metrics.Metric


class MetricNoteEdit(metrics.Annotation):
    kind: Literal['metric_note_edit']
    metric: metrics.Metric
    annotation_id: UUID
    version: UUID


class MetricNoteRemove(BaseModel):
    kind: Literal['metric_note_remove']
    metric: metrics.Metric
    annotation_id: UUID
    version: UUID
    note: str = Field(min_length=1, max_length=600)
    start_day: date
    end_day: date


class PlanningEdits(ExplicitFields, planning.SchedulingPreferences):
    enabled: bool | None = None
    duration_minutes: int | None = Field(None, ge=1, le=480)
    duration_seconds: int | None = Field(None, ge=1, le=28800)
    earliest: int | None = Field(None, ge=0, le=1439)
    latest: int | None = Field(None, ge=0, le=1440)
    weather: Literal['any', 'dry', 'sunny'] | None = None
    daylight_only: bool | None = None
    min_temperature_c: float | None = Field(None, ge=-40, le=50)
    max_temperature_c: float | None = Field(None, ge=-40, le=50)
    max_rain_percent: int | None = Field(None, ge=0, le=100)
    max_wind_kph: int | None = Field(None, ge=0, le=120)
    buffer_minutes: int | None = Field(None, ge=0, le=120)
    icon: str | None = Field(None, pattern=r'^[a-z][a-z-]{1,23}$')

    @model_validator(mode='after')
    def non_null_edits(self):
        clearable = {'icon', 'duration_seconds', *planning.SchedulingPreferences.model_fields}
        if any(getattr(self, key) is None for key in self.model_fields_set - clearable):
            raise ValueError('Specify concrete planning values.')
        return self


class PlanningEdit(BaseModel):
    kind: Literal['planning_edit']
    series_id: int = Field(gt=0)
    title: Title
    expected_version: AwareDatetime | Literal['new']
    changes: PlanningEdits

    @field_serializer('changes')
    def changes_only(self, changes):
        return changes.model_dump(mode='json', exclude_unset=True)


ExtendedAction = CalendarCreate | CalendarEdit | CalendarRemove | MetricNoteCreate | MetricNoteEdit | MetricNoteRemove | PlanningEdit


def calendar_details(request: Request, start: date, end: date, title: str = '') -> dict:
    local = json.loads(calendar.events(request, start, end).body)['events']
    external = connected.external_events(request, Response(), start, end, fresh=True)
    matches = [row for row in local + external['events'] if title.casefold() in row['title'].casefold()]
    fields = ('id', 'title', 'starts_at', 'ends_at', 'all_day', 'kind', 'task_title',
              'task_series_id', 'updated_at', 'source', 'calendar_label', 'read_only', 'has_guests',
              'recurring', 'blocks_time', 'notes')
    return {'start': str(start), 'end': str(end), 'connected_calendars_checked': external['complete'],
            'events': [{key: row.get(key) for key in fields} for row in matches[:80]],
            'truncated': len(matches) > 80}


def _current_event(request: Request, action: CalendarTarget) -> dict:
    if action.source:
        external = connected.external_events(request, Response(), action.day, action.day, fresh=True)
        rows = external['events']
    else:
        rows = json.loads(calendar.events(request, action.day, action.day).body)['events']
    row = next((row for row in rows if row['id'] == action.event_id), None)
    if not row or row['title'] != action.title or row.get('source') != action.source or row.get('read_only'):
        raise HTTPException(409, 'The event changed or is read-only. Ask Stellar to review it again.')
    version = row.get('updated_at')
    if not version:
        raise HTTPException(409, 'This event has no current version. Refresh before editing it.')
    if action.source:
        matches = version == action.version
    else:
        matches = datetime.fromisoformat(version) == datetime.fromisoformat(action.version)
    if not matches or bool(row.get('has_guests')) != action.has_guests:
        raise HTTPException(409, 'The event changed. Ask Stellar to review it again.')
    return row


def apply_extended(action: ExtendedAction, request: Request, response: Response):
    if isinstance(action, CalendarCreate):
        body = calendar.CalendarEvent(id=action.id or uuid4(), **action.model_dump(exclude={'id', 'kind', 'destination'}))
        if action.destination:
            destination = action.destination
            available = connected.connections(request, response)['connections']
            connection = next((row for row in available if row['id'] == str(destination.connection_id)), None)
            selected = next((row for row in (connection or {}).get('calendars', []) if row['id'] == destination.calendar_id), None)
            if not connection or connection['mode'] != 'write' or not selected or not selected.get('can_write') or selected['label'] != destination.label:
                raise HTTPException(409, 'The destination calendar changed or is read-only.')
            return connected.create_external(connected.ExternalEvent(**body.model_dump(), connection_id=destination.connection_id,
                                                                      calendar_id=destination.calendar_id), request)
        return calendar.create_event(body, request)
    if isinstance(action, (CalendarEdit, CalendarRemove)):
        row = _current_event(request, action)
        if isinstance(action, CalendarRemove):
            return connected.delete_external(action.event_id, request, action.version) if action.source else calendar.delete_event(
                UUID(action.event_id), datetime.fromisoformat(action.version))
        fields = {key: row.get(key) for key in ('title', 'notes', 'starts_at', 'ends_at', 'all_day', 'kind', 'task_title', 'task_series_id')}
        fields.update(action.changes.model_dump(exclude_unset=True))
        fields['notes'] = fields['notes'] or ''
        fields['task_series_id'] = fields['task_series_id'] or None
        if action.source:
            body = connected.ExternalEvent(**fields, connection_id=row['connection_id'], calendar_id=row['calendar_id'],
                                           remote_version=action.version, id=row.get('client_id') or uuid4())
            return connected.update_external(action.event_id, body, request)
        return calendar.update_event(UUID(action.event_id), calendar.CalendarEvent(**fields, version=action.version), request)
    if isinstance(action, (MetricNoteCreate, MetricNoteEdit, MetricNoteRemove)):
        from . import server
        if action.metric not in {module['id'] for module in server.api_metrics()['modules']}:
            raise HTTPException(409, 'The metric graph is not available.')
    if isinstance(action, MetricNoteCreate):
        fields = action.model_dump(exclude={'kind', 'id'})
        return metrics.create_annotation(metrics.NewAnnotation(id=action.id or uuid4(), **fields), request, response)
    if isinstance(action, (MetricNoteEdit, MetricNoteRemove)):
        notes = metrics.list_annotations(action.metric, request, response)['annotations']
        existing = next((row for row in notes if row['id'] == str(action.annotation_id)), None)
        if not existing or existing['version'] != str(action.version):
            raise HTTPException(409, 'This metric annotation changed. Review it again.')
        if isinstance(action, MetricNoteRemove) and (existing['note'] != action.note or
                existing['start_day'] != str(action.start_day) or existing['end_day'] != str(action.end_day)):
            raise HTTPException(409, 'This metric annotation changed. Review it again.')
    if isinstance(action, MetricNoteEdit):
        return metrics.update_annotation(action.annotation_id, metrics.UpdateAnnotation(
            **action.model_dump(exclude={'kind', 'metric', 'annotation_id'})), request, response)
    if isinstance(action, MetricNoteRemove):
        return metrics.remove_annotation(action.annotation_id, action.version, request, response)
    current = next((row for row in planning.planning(request, response)['tasks'] if row['series_id'] == action.series_id), None)
    if not current or current['title'] != action.title:
        raise HTTPException(409, 'This task changed. Ask Stellar to review the planning rules again.')
    changes = action.changes.model_dump(exclude_unset=True)
    if 'duration_minutes' in changes and 'duration_seconds' not in changes:
        changes['duration_seconds'] = None
    if changes.get('duration_seconds') is not None:
        changes['duration_minutes'] = (changes['duration_seconds'] + 59) // 60
    rule = planning.PlanningRule(**{**current['rule'], **changes})
    return planning.save_planning(action.series_id, rule, request, action.expected_version)
