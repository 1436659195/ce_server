# Communication and digital-person ownership

The CE daemon embeds independent communication and digital-person modules. Sharing a process and relay socket does not require either module to own the other's lifecycle.

`src/cli/messaging/host.ts` constructs and owns accounts, room memberships, keys, encrypted messages, read/search state, transport outbox, attachment storage and custody. This directory must not import the digital-person runtime, models, tools, terminals or ChatHub. `MessagingLocalApi`, the phone `msg.*` RPC and `ce msg` use this same authority.

`src/cli/bot-runtime/messaging-bridge.ts` is a communication client. It reads authenticated room membership, translates durable events into Runtime inputs, maps source references, acknowledges accepted model context and submits approved replies through generic send permits. Task/source/personality/working-directory policy remains in Runtime. Closing this bridge revokes its credentials and permits, while ordinary communication keeps running.

`ChatHub` owns digital-person configuration, onboarding, tool authorization, collaboration and native terminal consumers. Its compatibility getters and methods delegate to the independent host or bridge. Historical `chat-state.json` room data is migration/native-consumer metadata; current digital-person membership and keys come from the communication store. Saving personality, permissions or a working directory cannot recreate a departed membership or reactivate a disabled account.

`main.ts` creates communication first, then the optional executor through `digital-person-runtime.ts`. Run `ce --daemon --communication-only` or set `CE_DIGITAL_PEOPLE=0` to omit construction of BotRuntimeStore/Service. Normal startup retains current digital people and workbench behavior. Runtime startup/attachment failure is isolated; local communication and the relay remain available.

Legacy ChatHub identities are imported once with a durable source marker. Existing canonical/disabled/signed records take precedence; subsequent profiles never reverse-synchronize. Successful Runtime history migration is also marked and is not repeated from derived task history. Existing account/group/member/message ids and encrypted history are retained.

Executor unbind (`msg.executorUnbind`) closes digital-person access without closing the communication account or losing incoming messages. Communication account close is an explicit owner-authorized operation. The old `botRetire` RPC remains a documented compatibility composite that stops the digital person and leaves/closes its communication account; callers choosing it explicitly request both actions.

Digital-person `ce chat` compatibility operations use the same engine: join/leave and composite retirement share durable membership recovery; send returns an authoritative message reference; read acknowledges only the returned page with its coverage token; inbox never marks read. Signed revocation takes `--message-ref`, while numeric legacy sequences resolve through explicit account/room aliases. Collaboration sync does not acknowledge ordinary messages. Native terminal wire compatibility remains an application consumer.

Join intents and signed self-leave intents are persisted before dispatch. An uncertain result keeps account closure pending across restart. Authenticated `group-membership-resolve` queries only that host's exact account/owner and returns membership facts without chat history, so recovery does not depend on an invitation remaining valid. Signed leave retries preserve their original operation id and control version even if another local account advances the shared room cache. Both relay and CE must be updated for these recovery operations.

Acceptance uses isolated fixtures and a real local WebSocket relay, never test messages in user rooms. `test/messenger-host-e2e.test.ts` covers host-only accounts, human membership, phone E2EE, custody-backed encrypted files, read/search/unread, exact acknowledgements and disconnected recovery. Bridge tests separately cover replay, close/reattach, source conflicts and authorization revocation; workbench/native terminal regressions remain in the full suite.
