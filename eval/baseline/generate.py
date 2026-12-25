"""Generates the baseline: one tool per endpoint, made by FastMCP from the company API's OpenAPI document.

    pip install fastmcp==4.2.11
    npx tsx eval/baseline/print-openapi.ts | python eval/baseline/generate.py > eval/baseline/tools.json

Nothing is edited by hand. The only customisation is the one that every operator would make: the Idempotency-Key header
is left out of the document, because a model cannot know what to put there. The runner fills it in.
"""

import asyncio
import json
import sys

import fastmcp
import httpx2
from fastmcp import Client, FastMCP


async def main() -> None:
    document = json.load(sys.stdin)
    for operations in document["paths"].values():
        for operation in operations.values():
            operation["parameters"] = [p for p in operation["parameters"] if p["in"] != "header"]
    server = FastMCP.from_openapi(openapi_spec=document, client=httpx2.AsyncClient(base_url="http://company.example"))
    async with Client(server) as client:
        tools = [
            {"name": t.name, "description": t.description, "inputSchema": t.inputSchema}
            for t in await client.list_tools()
        ]
    json.dump({"generator": f"fastmcp {fastmcp.__version__}", "tools": tools}, sys.stdout, indent=2)
    print()


asyncio.run(main())
