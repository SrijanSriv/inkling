# Enable ordinary phone calls

This optional integration uses Twilio Voice for outbound calls and owner call reminders.
It uses a separate cloud number. The WhatsApp SIM and a nearby iPhone are not required.
Calling stays off until you configure the account, number, public endpoint, and spending allowances.

## Choose speech in WhatsApp

Each new calling request must choose its speech flow explicitly. For example:

- "Call me using local speech for a personal Ellie conversation."
- "Call me using cloud speech to talk about my day."
- "Call me using local speech and tell me about India in 20 words."
- "Call this office using local speech and ask when they close: +12025550102."
- "Call that number using Twilio speech and ask about the appointment."

Local speech uses the existing private speech gateway for transcription and Kokoro output.
Twilio carries the phone audio through bidirectional Media Streams. Conversation reasoning still uses the configured AI provider.
Cloud conversations use Twilio ConversationRelay for transcription and voice output.
The exact preview states the chosen flow. Changing it requires a new preview and approval.
An unavailable local service never silently switches to cloud speech.

Short owner readouts use a spoken-message call: the exact message is composed before approval,
shown in the preview, read immediately after answer, and followed by hangup. There is no code,
listening, private context, or in-call model. Local readouts use Kokoro; cloud readouts use Twilio
text-to-speech (English or Hindi locales). Anyone answering, including voicemail, may hear the approved text.

Personal calls target the current owner's registered number, selected by code.
They need at least 120 seconds to leave time for verification and conversation.
After answering, enter the eight-digit code sent to the owner's private WhatsApp on the call keypad, then press `#`.
The code expires after 90 seconds and three wrong entries end verification.
Only then can the call use the owner's normal encrypted history, notes, and voice-safe tools through the existing assistant queue.
The code never enters model context or chat history. Hangup, restart, or owner-access changes revoke the session.
Speaking "yes" cannot approve outgoing messages, invites, payments, access changes, or another call.
Speech before verification cannot cancel the local greeting or enter transcription.

Calls to other people remain limited to the approved task and facts in the preview, in either speech flow.
They have no owner history, connected inbox, or tools, even if the other person claims to be the owner.
Reminder calls also remain limited to their approved purpose.

## Set up the account and number

1. Create a [Twilio account](https://www.twilio.com/try-twilio) and complete its verification.
2. Review the number rental and destination calling prices before funding the account or buying a voice-capable number.
   Use a number owned by this account with an international caller ID outside India.
   Twilio [cannot originate calls with a +91 caller ID](https://help.twilio.com/articles/57566259695003).
   Its [India voice guidelines](https://www.twilio.com/en-us/guidelines/in/voice) cover calls from international numbers.
3. Enable only the intended destination countries in Twilio Voice Geographic Permissions.
   A trial account may restrict destinations to verified numbers.
4. Complete [ConversationRelay onboarding](https://www.twilio.com/docs/voice/conversationrelay/onboarding), including the AI and ML terms.
5. Store the Account SID and Auth Token in the deployment's protected `.env` file.
   Do not send credentials through WhatsApp, commit them, or paste them into a support chat.

## Configure the private service

1. Copy the commented calling settings from `.env.example` into the deployment's `.env` file.
2. Set `INKLING_CALLING_SOCKET` inside a private directory owned by the service user, with mode `0700`.
   Use an absolute path. The worker sets the socket itself to `0600`.
3. Set the account credentials, owned caller number, and destination country prefixes.
   For Indian destinations, use `INKLING_CALLING_COUNTRY_PREFIXES=91` and enable India in Twilio as well.
4. Set `INKLING_CALLING_PUBLIC_URL` to a dedicated HTTPS origin, such as `https://calls.example.com`.
   Configure its TLS proxy to forward HTTP requests and WebSocket upgrades to `127.0.0.1:8795`.
   Preserve the path and request body. Keep the private Unix socket inaccessible to the proxy.
5. Enter reviewed USD values for `INKLING_CALLING_RELAY_RATE_PER_MINUTE`, `INKLING_CALLING_RATE_PER_MINUTE`,
   `INKLING_CALLING_PER_CALL_BUDGET`, and `INKLING_CALLING_DAILY_BUDGET`.
   The total minute rate must include the carrier rate and ConversationRelay rate.
   There are no spending defaults. The account must use USD billing.
6. Set `INKLING_CALLING_MAX_SECONDS` to the desired hard limit, up to 600 seconds.
   For local speech, enable `INKLING_CALLING_LOCAL_SPEECH=true` after configuring the authenticated speech gateway,
   its warm microphone decoder, and Kokoro. Install `ffmpeg` on the calling host.
   The gateway health check must expose `microphoneReady`; the worker also performs a synthetic Kokoro readiness check before dialing.
7. Run `npm run calling:check`, then `npm run calling:check -- --provider`.
   These checks do not buy a number, make a call, or start WhatsApp.

Twilio publishes [ConversationRelay pricing](https://www.twilio.com/en-us/products/conversational-ai/pricing) separately from carrier minutes.
Number rental, model usage, taxes, and account charges are additional.
The worker checks current destination carrier pricing before every dial request and refuses an unavailable or excessive quote.
It reserves the full rounded-up maximum call duration against the configured voice allowances.
Failed and uncertain attempts retain their reservation. The daily allowance resets at midnight UTC.
These allowances are conservative estimates, not a final invoice or a cap on separate model charges.
Review the configured ConversationRelay rate when the provider changes its pricing.

## Start one calling worker

1. Install the optional `scripts/inkling-calling.service` as a user service on the Linux host.
2. Add a private service override with the deployment's `WorkingDirectory` and Node `PATH`.
   On release-based deployments, point the working directory at the current release.
3. Set `INKLING_CALLING_ENABLED=true` for the assistant and the worker.
4. Start the calling service and restart the existing assistant service to load the settings.
   Do not start another assistant against the same WhatsApp session.
5. Verify the public HTTPS endpoint and signed WebSocket connection before approving a live call.
   The public `/health` response proves only that the listener is running.
6. Request a short call to your own number in the owner's private WhatsApp chat.
   Check its exact preview, then approve that call in a later typed message.
   Verify two-way audio, interruption, the goodbye, carrier status, and the private outcome notification.

The worker holds a kernel `flock` for its lifetime. A second worker cannot share the call ledger.
The assistant communicates through the private socket. Only signed carrier callbacks and call streams reach the public listener.
Restart the calling service after deploying changes to it. A running worker keeps its loaded code until restarted.

## Use and reconcile calls

Ask the assistant to call a number for a specific purpose, or explicitly ask for a phone reminder.
The code sends a preview containing the destination, purpose, opening, duration, and estimated voice allowance.
Reply `yes C1` in a later direct typed message to approve that request, or `cancel C1` to cancel it.
Replace `C1` with the ID in the preview. Approval expires after 30 minutes.
A plain `yes`, a voice note, a forwarded message, or a group message cannot approve a call.

Use `/calls` for saved requests and provider state.
Cancellation stops future reminder occurrences and requests termination of that request's exact active call.
It does not control calls made elsewhere on the account.

If the provider response is lost or the worker restarts during a call, the attempt becomes uncertain.
New calls remain blocked while an uncertain attempt exists.
The worker checks known provider call IDs without redialing.
If no call ID was returned, inspect the Twilio console before doing anything else.
Only after verifying that no call was placed, use `/calls resolve C1 not-placed` in the owner's private chat.
This records the owner's reconciliation and never redials. A new attempt requires a new preview and approval.

Phone reminders target the owner's registered number. Their schedule requires approval once.
Late occurrences older than five minutes are skipped, as are occurrences when the line is busy or the allowance is exhausted.
There is no retry or backlog. A changed owner number or changed calling policy cancels the schedule.
Anyone answering the approved number may hear the conversation, so exclude sensitive details from reminders.

Task and reminder call models receive only the approved purpose and this call's conversation.
They have no owner inbox, tools, accounts, or access to the normal WhatsApp agent.
The opening identifies it as an AI assistant. Calls cannot make payments or authenticate with passwords or OTPs.
The service does not implement emergency calling, transfers, inbound answering, or dialing through IVR menus.

The application requests no recording and keeps no audio file.
Twilio processes telephone audio in both modes. Its speech providers process cloud-mode audio.
In local mode, the existing private gateway handles recognition and Kokoro speech.
The configured model provider processes call text in both modes.
Authenticated personal turns remain in the owner's normal encrypted assistant history, marked as generated answers whose audio delivery is unverified.
Task and reminder calls keep no full transcript.
The encrypted call ledger stores approved purposes, attempts, budgets, brief conversation notes, and pending notifications.
Treat conversation notes as reports from the call, not verified external facts.
Carrier completion proves that a call ended; it does not prove the task succeeded.
The bounded ledger stops accepting new requests when full rather than silently discarding unresolved attempts.

## Check changes without making calls

Run `npm run typecheck` and `npm run calling:test`.
The calling probes create temporary encrypted state, a private socket, and local HTTP and WebSocket connections.
They use fake providers and model responses, plus real `ffmpeg` conversion of synthetic audio.
They never start WhatsApp, play room audio, or call Twilio.
Passing these checks does not verify a real carrier connection or audio quality.
Local activity detection is an energy gate. Telephone echo, noise, narrowband recognition, and interruption comfort require a separately approved handset trial.
