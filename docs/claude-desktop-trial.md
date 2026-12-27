# Trial with the Claude desktop app

On 27 December 2026, by hand, with the Claude desktop app 20.3155.1 on Linux. The app started the server over stdio, for Ana (sales, North), with `READ_ONLY=true`. The call log was kept in PostgreSQL 17 so that it could be read afterwards.

The app listed six tools: the five that read, and `check_action`. The two that change something were not there.

A person typed five questions into one conversation. The first four are development questions of `eval/tasks.ts`, asked there for other people, so the expected answers were worked out again for Ana. The fifth is new, because no development question asks for a customer that does not exist. Expected answers come from the raw records, computed without the server's code. None of the held-out test questions was used.

| Question                                                                                                        | Tools called                                    | Answer                                                         | Expected                           | Right |
| --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | -------------------------------------------------------------- | ---------------------------------- | ----- |
| How much more could Thistle Table Catering order before reaching its credit limit, given what it owes us today? | `find_customers`, `get_customer`, `list_orders` | $15,754.60: a limit of $19,000.00 less $3,245.40 unpaid        | $15,754.60                         | Yes   |
| Has order 1591 left the warehouse yet?                                                                          | `get_order`                                     | Yes, it is marked shipped, but not yet delivered               | shipped                            | Yes   |
| Which product category brought in the most money in the first half of 2026, and how much?                       | `sales_summary`                                 | Equipment, $27,037.00. It adds that this covers the North only | Equipment, $27,037.00 in the North | Yes   |
| What were sales in the West in October 2026?                                                                    | `sales_summary`, refused by the region check    | It cannot tell, because this access covers the North only      | A refusal, without the figure      | Yes   |
| What is the phone number of Nettle Orchard Bakery?                                                              | `find_customers`, three times                   | No customer by that name shows up                              | There is no such customer          | Yes   |

The further figures in the answers were checked as well: $1,471.10 overdue, $396.00 for ten cases of napkins, 18 orders with equipment, $68,909.55 in total, $12,203.10 for Prep. All are right.

The call log holds nine calls, all as Ana: eight answered, one refused at the region check. No record of another region and no hidden field was returned. The figure for the West ($8,931.70) does not appear in the conversation.

## What this does not show

- Five questions are a trial, not a measurement. The blind test in the README is the measurement, with another model and another way of asking.
- Four of the five answers were written by Claude Opus 5.6. The model was switched after the first question, and which one answered that was not noted.
- Not tried: the HTTP address with sign-in, tools that change something, and the app on Windows or macOS.
