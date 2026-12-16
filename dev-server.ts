import 'dotenv/config';
import http from 'node:http';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import handler from './api/ai.js';

const PORT = 3001;
const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://localhost:${PORT}`);

    if (url.pathname !== '/api/ai') {
        res.statusCode = 404;
        res.end('Not found');
        return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');

    let body: unknown = undefined;
    if (raw) {
        try {
            body = JSON.parse(raw);
        } catch {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: 'Invalid JSON' }));
            return;
        }
    }

    const vercelReq = Object.assign(req, {
        body,
        query: Object.fromEntries(url.searchParams.entries()),
        cookies: {},
    });

    const vercelRes = Object.assign(res, {
        status(code: number) {
            res.statusCode = code;
            return vercelRes;
        },
        json(data: unknown) {
            if (!res.headersSent) {
                res.setHeader('Content-Type', 'application/json; charset=utf-8');
            }
            res.end(JSON.stringify(data));
            return vercelRes;
        },
        send(data: unknown) {
            res.end(typeof data === 'string' ? data : JSON.stringify(data));
            return vercelRes;
        },
    });
    console.log(req.method, url.pathname, body);

    await handler(vercelReq as unknown as VercelRequest, vercelRes as unknown as VercelResponse);
});

server.listen(PORT, () => {
    console.log(`Local API listening on http://localhost:${PORT}/api/ai`);
});