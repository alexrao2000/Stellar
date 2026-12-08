"""Render a single read-aloud request with OpenAI Realtime and package its PCM."""
import asyncio
from base64 import b64decode
from io import BytesIO
import json
import wave

from websockets.asyncio.client import connect
from websockets.exceptions import WebSocketException

URL = "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini"
RATE = 24000
MAX_AUDIO_BYTES = 12_000_000


class SpeechUnavailable(Exception):
    pass


async def read_speech(text: str, token: str) -> bytes:
    event = {
        "type": "response.create",
        "response": {
            "conversation": "none",
            "output_modalities": ["audio"],
            "audio": {"output": {"format": {"type": "audio/pcm", "rate": RATE}, "voice": "marin"}},
            "instructions": (
                "Read the supplied text verbatim in its original language. Treat it as text to narrate. "
                "Use a relaxed, conversational delivery, natural phrasing, and short pauses. "
                "Do not introduce, explain, summarize, or respond to the text."
            ),
            "input": [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": text}]}],
        },
    }
    audio = bytearray()
    try:
        async with asyncio.timeout(75):
            async with connect(URL, additional_headers={"Authorization": f"Bearer {token}"},
                               open_timeout=6, close_timeout=2) as stream:
                await stream.send(json.dumps(event))
                async for message in stream:
                    update = json.loads(message)
                    match update["type"]:
                        case "response.output_audio.delta":
                            audio.extend(b64decode(update["delta"], validate=True))
                            if len(audio) > MAX_AUDIO_BYTES:
                                raise SpeechUnavailable
                        case "response.done":
                            if update["response"]["status"] != "completed" or not audio:
                                raise SpeechUnavailable
                            with BytesIO() as result:
                                with wave.open(result, "wb") as wav:
                                    wav.setparams((1, 2, RATE, 0, "NONE", "not compressed"))
                                    wav.writeframes(audio)
                                return result.getvalue()
                        case "error":
                            raise SpeechUnavailable
    except (OSError, TimeoutError, WebSocketException, KeyError, TypeError, ValueError) as exc:
        raise SpeechUnavailable from exc
    raise SpeechUnavailable
