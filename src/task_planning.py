"""Scheduling rules belong to a task series, including after a rename.

These are current planning preferences, separate from historic completion rules.
Clients receive task identity and version titles so records and booked slots can
be reconciled across renames. No title automatically enables outdoor planning.
"""
from __future__ import annotations

from datetime import datetime
from typing import Literal

from fastapi import APIRouter, HTTPException, Request, Response
from postgrest.exceptions import APIError as PostgrestError
from pydantic import AwareDatetime, BaseModel, Field, model_validator

from .calendar_connections import _db, owner

router = APIRouter()


class SchedulingPreferences(BaseModel):
    rain_preference: Literal['dry_only', 'light', 'jacket'] | None = Field(
        None, description='Dry only, light rain acceptable, or light rain acceptable with a jacket.')
    preferred_start: int | None = Field(None, ge=0, le=1439, description='Preferred start of the time window in local minutes. A preference, not a cutoff.')
    preferred_end: int | None = Field(None, ge=0, le=1440, description='Preferred end of the time window in local minutes.')
    indoor_fallback: bool | None = Field(None, description='Whether to offer indoor alternatives after outdoor options.')
    scheduling_note: str | None = Field(None, max_length=240, description='A user-stated scheduling preference that the other fields cannot express.')


class PlanningRule(SchedulingPreferences):
    enabled: bool = True
    duration_minutes: int = Field(default=15, ge=1, le=480)
    duration_seconds: int | None = Field(default=None, ge=1, le=28800)
    earliest: int = Field(default=420, ge=0, le=1439)
    latest: int = Field(default=1260, ge=0, le=1440)
    weather: Literal['any', 'dry', 'sunny'] = 'any'
    daylight_only: bool = False
    min_temperature_c: float = Field(default=2, ge=-40, le=50)
    max_temperature_c: float = Field(default=30, ge=-40, le=50)
    max_rain_percent: int = Field(default=30, ge=0, le=100)
    max_wind_kph: int = Field(default=40, ge=0, le=120)
    buffer_minutes: int = Field(default=0, ge=0, le=120)
    icon: str | None = Field(default=None, pattern=r'^[a-z][a-z-]{1,23}$')

    @model_validator(mode='after')
    def valid_window(self):
        if self.max_temperature_c < self.min_temperature_c:
            raise ValueError('The maximum temperature must be above the minimum')
        duration = (self.latest - self.earliest) % 1440 or 1440
        seconds = self.duration_seconds if self.duration_seconds is not None else self.duration_minutes * 60
        if seconds > duration * 60:
            raise ValueError('The task must fit inside its allowed time window')
        return self


@router.get('/api/calendar/task-planning')
def planning(request: Request, response: Response):
    from . import server
    response.headers['Cache-Control'] = 'no-store'
    user = owner(request)
    rows = _db().table('task_planning_rules').select('series_id,rule,updated_at').eq('owner_id', user).execute().data or []
    rules = {row['series_id']: row for row in rows}
    tasks = []
    definitions = server._definitions()
    for sid, versions, version in server._current_series(definitions):
        if not any(v.get('active') for v in versions) or not all(server._live(v) for v in versions):
            continue
        summary = server._task_summary(versions)
        if summary.get('binned'): continue
        stored = rules.get(sid, {})
        tasks.append({'series_id': sid, 'title': summary['title'], 'titles': sorted({v['title'] for v in versions}),
                      'starts_on': min((v.get('starts_on') or '0001-01-01') for v in versions), 'ends_on': summary.get('ends_on'),
                      'rule': PlanningRule(**stored.get('rule', {})).model_dump(), 'updated_at': stored.get('updated_at')})
    return {'tasks': tasks, 'defaults': PlanningRule().model_dump()}


@router.put('/api/calendar/task-planning/{series_id}')
def save_planning(series_id: int, body: PlanningRule, request: Request,
                  expected_version: AwareDatetime | Literal['new'] | None = None):
    from . import server
    if series_id not in server._series(server._definitions(fresh=True)):
        raise HTTPException(404, 'Task not found')
    user = owner(request)
    db = _db()
    existing = db.table('task_planning_rules').select('rule,updated_at').eq('owner_id', user).eq('series_id', series_id).execute().data or []
    current = existing[0] if existing else None
    changed = HTTPException(409, 'Planning rules changed. Ask Stellar for an updated plan.')
    values = {'rule': body.model_dump()}
    if current:
        # Older forms and partial clients must not erase a remembered preference.
        for key in {'icon', *SchedulingPreferences.model_fields} - body.model_fields_set:
            values['rule'][key] = current['rule'].get(key)
    query = db.table('task_planning_rules')
    if current:
        version = current['updated_at']
        if expected_version is not None:
            if PlanningRule(**current['rule']).model_dump() == values['rule']:
                return {'series_id': series_id, **values, 'updated_at': version}
            if expected_version != datetime.fromisoformat(version):
                raise changed
        update = query.update(values).eq('owner_id', user).eq('series_id', series_id)
        if expected_version is not None:
            update = update.eq('updated_at', version)
        rows = update.execute().data or []
        if not rows:
            raise changed
    elif expected_version not in (None, 'new'):
        raise changed
    else:
        try:
            rows = query.insert({'owner_id': user, 'series_id': series_id, **values}).execute().data or []
        except PostgrestError as exc:
            if exc.code == '23505' and expected_version is not None:
                raise changed from None
            raise
    return {'series_id': series_id, 'rule': values['rule'], 'updated_at': rows[0]['updated_at']}
