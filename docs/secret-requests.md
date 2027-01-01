# Credential requests as a card in chat (secret-drop issue 3)

An agent that needs an API key, token or password asks for it with a card in the WizardOS chat. The owner types the value there; it goes encrypted to that agent and nowhere else.

**Off until the owner turns it on:** Settings › Try new features › Secure credential cards (`wizard/chat-secret-requests`). While it is off no agent has the tool, every call is refused and the route answers 404. It needs the Secret Drop app, and the agent must be allowed to use that app (Connections).

## The way of one request

1. The agent calls `wizard_secret_request` with `key`, `label` and its own X25519 `public_key`.
2. The Service makes the request at the Secret Drop app. The name on the card is the agent signed in on the gateway; there is no argument for it.
3. The tool answers with a request id, a card line (`WIZARD_ACTION_V1`, app `secret-drop`) and a command for the agent. The command carries the pickup secret encrypted to the agent's key.
4. The shell sees the card line and asks `GET /wizard/v1/secret-requests/<id>`. An id this Service did not make is 404 and draws no card, so text alone can't make one.
5. The browser encrypts the value to the agent's key and posts `{version, suite, enc, ct}` to the same path. The Service adds the one-time capability and hands it to Secret Drop, which accepts one submission.
6. The agent picks it up with Secret Drop's own client and decrypts it locally.

## Who holds what

| Part | Where it is |
|---|---|
| the value | the owner's browser, then the agent's machine; only ciphertext in between |
| submit capability | the Service until something is submitted or the request ends, then deleted |
| pickup secret | the Service until the request ends; the agent, in its private request file |
| request id, key name, label, agent name | the chat and the card; none of them opens anything |

`<WIZARD_OS_HOME>/secret-requests.json` (0600) keeps the last 500 requests so an old card still says how it ended. Ids, labels and ciphertext are never logged.

A box whose Secret Drop has its own agent token (`SECRET_DROP_API_TOKEN`) gets no cards: the tool says so and the agent sends a link as before.
