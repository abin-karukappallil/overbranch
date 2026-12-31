"""Restricted Wisp v1 TCP transport for the Codex guest."""
import asyncio
import ipaddress
import socket
import ssl
import struct

from fastapi import WebSocketDisconnect

HOSTS = {b"auth.openai.com", b"chatgpt.com"}
CREDIT = struct.pack("<I", 32)


def destination(payload):
    if payload[:3] != b"\x01\xbb\x01" or payload[3:] not in HOSTS:
        raise ValueError("Only Codex HTTPS destinations are allowed")
    return payload[3:].decode("ascii")


def client_hello(data, host):
    """Check SNI before forwarding any bytes to a shared CDN address."""
    if len(data) > 65536:
        raise ValueError("Oversized ClientHello")
    names = []
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.sni_callback = lambda _, name, __: names.append(name)
    incoming = ssl.MemoryBIO()
    parser = ctx.wrap_bio(incoming, ssl.MemoryBIO(), server_side=True)
    incoming.write(data)
    try:
        parser.do_handshake()
    except ssl.SSLWantReadError:
        return False
    except ssl.SSLError:
        # The parser has no server certificate and stops after ClientHello.
        if names == [host]:
            return True
    raise ValueError("Invalid TLS destination")


async def dial(host):
    addresses = await asyncio.get_running_loop().getaddrinfo(
        host, 443, family=socket.AF_INET, type=socket.SOCK_STREAM)
    ip = addresses[0][4][0]
    if not ipaddress.ip_address(ip).is_global:
        raise ValueError("Non-public destination")
    return await asyncio.open_connection(ip, 443)


async def serve(ws):
    streams = {}
    tasks = set()

    async def send(kind, sid, data):
        await ws.send_bytes(struct.pack("<BI", kind, sid) + data)

    async def stream(sid, host, queue):
        writer = None
        downstream = None
        try:
            hello = bytearray()
            async with asyncio.timeout(15):
                while True:
                    hello.extend(await queue.get())
                    if client_hello(hello, host):
                        break
                reader, writer = await dial(host)
            writer.write(hello)
            await writer.drain()
            await send(3, sid, CREDIT)

            async def download():
                while data := await reader.read(32768):
                    await send(2, sid, data)

            async def upload():
                while True:
                    writer.write(await queue.get())
                    await writer.drain()
                    await send(3, sid, struct.pack("<I", 32 - queue.qsize()))

            downstream = asyncio.create_task(download())
            upstream = asyncio.create_task(upload())
            try:
                await asyncio.wait([downstream, upstream], return_when=asyncio.FIRST_COMPLETED)
            finally:
                for task in (downstream, upstream):
                    task.cancel()
                await asyncio.gather(downstream, upstream, return_exceptions=True)
        except (TimeoutError, OSError, ValueError, WebSocketDisconnect):
            pass
        finally:
            if writer:
                writer.close()
            if streams.get(sid, (None,))[0] is queue:
                streams.pop(sid)
                await send(4, sid, b"\x02")

    await send(3, 0, CREDIT)
    try:
        while True:
            packet = await asyncio.wait_for(ws.receive_bytes(), 300)
            if not 5 <= len(packet) <= 65541:
                raise ValueError()
            kind, sid = struct.unpack_from("<BI", packet)
            if kind == 1:
                if not sid or sid in streams or len(streams) >= 8:
                    raise ValueError()
                host = destination(packet[5:])
                queue = asyncio.Queue(32)
                task = asyncio.create_task(stream(sid, host, queue))
                streams[sid] = queue, task
                tasks.add(task)
                task.add_done_callback(tasks.discard)
            elif kind == 2 and sid in streams:
                streams[sid][0].put_nowait(packet[5:])
            elif kind == 4 and sid in streams:
                streams.pop(sid)[1].cancel()
            elif kind not in (2, 4):
                raise ValueError()
    except WebSocketDisconnect:
        pass
    except (TimeoutError, KeyError, ValueError, asyncio.QueueFull):
        await ws.close(code=1008)
    finally:
        streams.clear()
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
