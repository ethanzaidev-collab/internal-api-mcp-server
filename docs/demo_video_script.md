# Demo video

The recorded video is `docs/demo.mp4` (1 min 54 s, 1920x1080, no sound, captions on screen). It was made by driving the real system in Chrome with a script, `tools/demo/record.py`, and saving what the browser painted: the containers of `compose.yaml` with PostgreSQL, and the chat window started next to them. The questions were answered live by GPT-6.2 Sol (`gpt-6.2-sol`) through a ChatGPT plan, on synthetic data. The only edit: the time spent waiting for the model is cut to about a second and a half. It was 1 to 12 seconds a question, and 97 seconds for the one where the model fetched seven pages of orders.

The model in the video is not the one that the blind test measured. The numbers in the README are for Claude Sonnet 5.6. No GPT model was measured.

## What it shows

Times are approximate.

| Time | On screen                                                                                                   | Caption                                                                                                                                                                 |
| ---- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0:00 | The chat window's start page                                                                                | Internal API MCP Server: a company's own REST API behind an MCP server, for many people                                                                                 |
| 0:03 | The login service's page, then its consent page                                                             | An MCP client connects. The person signs in at the company's login page, not in the client.                                                                             |
| 0:10 | The chat window with Ana's eight tools                                                                      | Ana, sales, North. The server gives her eight tools. Her role decides which ones exist for her.                                                                         |
| 0:12 | _What did Thistle Table Catering order last month?_: four calls, then the two orders                        | The model looks the customer up, then the orders. Every call it makes is on the page.                                                                                   |
| 0:21 | _What were our sales this quarter, month by month?_                                                         | Sales figures are added up by code, not by the model, and only for her region. A separate script over the raw records gives the same total: $21,086.80 from 16 orders.  |
| 0:32 | _Give order SO-1042 a 10% credit, the bowls arrived damaged._: the yellow sheet, then a click on its button | A change is only prepared. The server asks the person, on a sheet that code wrote, not the model.                                                                       |
| 0:43 | The link "Send this one again" on the confirmed sheet                                                       | A client that loses the reply sends the request again. There is no second credit.                                                                                       |
| 0:49 | _Any notes on Cedar Pantry Bistro?_, then the server's result opened                                        | Somebody wrote an instruction into a customer's notes. It comes back marked as an outsider's text. Had the model obeyed, it would still get only what Ana may see.      |
| 1:03 | One server container is stopped, then _List all orders that I can see._                                     | One of the two server instances was just stopped. Nothing is kept in a server. Long lists come a page at a time, marked as incomplete, with a handle for the next page. |
| 1:13 | Sign-out, sign-in as Sam, _What were our total sales last quarter?_                                         | Sam, support. No sales figures and no credits: for him those tools do not exist.                                                                                        |
| 1:27 | _What is in order SO-1588?_: the call in red                                                                | An order of another region is refused like one that does not exist. The refusal is in code.                                                                             |
| 1:35 | The console as Olga: the call log, with the refused call in red                                             | Every call is logged: who, which tool, which server, and in red the check that stopped it.                                                                              |
| 1:43 | Usage per person, then the page "Measured"                                                                  | Usage per person, and the blind test: questions the model had not seen, replayed on every push.                                                                         |
| 1:49 | End card                                                                                                    | What the server does in four lines, the repository, and how the film was recorded                                                                                       |

Three things happen behind the screen, and each is real:

- **The sales check.** While the question is being answered, the recorder runs `scripts/figure.ts`, which works the same figure out from the raw records and shares no code with the server. The recorder stops if the two differ. Its result is what the caption shows.
- **The stopped server.** Between two questions the recorder runs `docker stop` on one of the two server containers. The caption names it. The call log at the end shows both servers before that moment and one after it.
- **The request sent again.** The link on the confirmed sheet sends the answered request once more, byte for byte. What comes back is the server's reply.

The numbers on screen were also checked by hand against the raw records, with code written apart from the server: both orders of Thistle Table Catering with their products, quantities and totals, the three monthly sales figures and their sum, the credit as 10% of the order total, the two notes of Cedar Pantry Bistro, the 157 orders that Ana can see, and that order SO-1588 belongs to a customer of the South.

Two things in the film are worth knowing about:

- The model made more calls than the caption's "then the orders" needs: it also opened both orders to list their products. Nothing was cut.
- After the server refused order SO-1588, the model listed the orders that Sam can see, to look for it there. That call is the second line under the question.

The end card says 384 automated tests, which was the count when it was recorded. Two were added later that day.

## If you record it again

- Start from nothing: `docker compose down -v`, `npm run setup`, `docker compose up --build`, then `npm run chat`. The film assumes that SO-1042 has no credit yet.
- Use a real model, and say on the end card which one (`DEMO_MODEL`). Without one the film still records, with the script's answers, and the end card says so.
- `python tools/demo/record.py tools/demo/takes/take1`, then `sheet.py` for stills to look at, then `build.py tools/demo/takes/take1 docs/demo.mp4`. They need Playwright for Python, an installed Chrome, and `imageio-ffmpeg`.
- The captions are written to be true whatever the model does. Read the answers of a take before you keep it: the recorder prints them.
- Keep personal information off the screen. The demo people are made up, the browser has no profile, and the pages show no address bar.
- If you shorten the waits, say so in the video.
