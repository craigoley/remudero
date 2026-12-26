# CodeQL alert 1355 and the product-ID path

CODEQL-1355-LOCATION: js/remote-property-injection src/lib/product-research.ts:378 @ main at 2026-12-16T22:14Z

CODEQL-1355-VERDICT: CONFIRMED. The reported research write uses the product ID from the parsed command after the owner’s product is loaded from the intent store. Every product-ID lookup traced below uses a validated or store-generated ID.

The supplied alert record reports high severity and an open alert at the observation time. It has no scan SHA. The last local first-parent commit before that time (`f109b67212524d9828c2e7581fe33104d07b3f58`) supplies the historical source reference. At line 378, the answer checkpoint builds the research `products` map with `[input.productId]` as a computed property. Before that write, `execute` parses the command at lines 332–334 and loads the product from the intent store at lines 335–341. The command schema uses `productIdSchema` at line 119, and the shared schema already requires `^prd_[a-f0-9]{32}$` in `src/lib/product-intent.ts:13`.

## Current lookup paths

These line numbers refer to `f6908a25f5902c0d7d31c20a9e4bd706db31bc60`, where the checkout and local `origin/main` agree. The shared product-ID schema still has the same pattern.

| Entry point | Validation and owner lookup |
| --- | --- |
| Direct intent read | `GET /v1/products` passes the verified actor and query `id` to `store.read` (`src/lib/product-routes.ts:37–46`). The store validates `id` at `src/lib/product-intent-store.ts:264` before loading owner state and indexing `state.products[id]` at line 266. The actor determines the owner file at lines 28–33, and the stored owner key is checked at lines 126–128. |
| Intent write and transition | The POST body reaches `store.write` at `src/lib/product-routes.ts:64–70`. The write and internal transition schemas declare optional and required product IDs respectively (`src/lib/product-intent.ts:45–47,115–116`). The store passes parsed data to `persist` at `src/lib/product-intent-store.ts:219–224,240–245`. For a new product, `persist` generates a `prd_` ID with 32 hexadecimal characters at line 193. The existing-product lookup at line 194 uses the parsed or generated ID. |
| Intent state load | Stored product keys and receipt product IDs are checked by `productOwnerStateSchema` (`src/lib/product-intent.ts:129–137`). Its refinement indexes `state.products[receipt.productId]` at line 147 using the parsed receipt ID. |
| Research run and evidence | `POST /v1/products/research` forwards the parsed JSON body to `service.run` (`src/lib/product-routes.ts:83–96`). `run` delegates to `execute` (`src/lib/product-research.ts:522–523`), which validates the command and then passes the parsed product ID to `store.read` at lines 336–340. The same ID keys the actor’s research lookups at lines 356, 384, 405 and 410 and the map updates at lines 382 and 429. `recordEvidence` receives that ID at line 438 and sends it through the validated intent read and transition methods at lines 450, 456–469 and 473–481. |
| Evaluation command | `POST /v1/products/evaluation` passes the JSON body and verified actor to `execute` (`src/lib/product-routes.ts:282–294`). The command schema applies `productIdSchema` (`src/lib/product-evaluation.ts:38–39`), and `execute` passes parsed data to `run` at lines 144–149. `run` reads the product at line 176 and sends the same ID to the intent transition at lines 191–196. The evaluation journal lookup at lines 171–174 is keyed by a request digest. |
| Evaluation history | `ProductEvaluationService.history` validates its argument at `src/lib/product-evaluation.ts:159`, then requires a successful intent read at lines 160–161 before opening the actor’s journal. It filters receipt values by `productId` at line 164. The journal schema validates receipt product IDs at lines 54–65 and the read checks the journal’s owner key at lines 240–242. The evaluation HTTP route exposes command execution. |

## Hardening and regression coverage

W1-T17160 landed in #22949 on 2026-12-20 (`e0173b7ca409f3bbaac325d2bca47d8efc1cb358`). The current research code still builds null-prototype records at `src/lib/product-research.ts:172–174`. It rebuilds both research maps after parsing and initializes both that way for a missing owner file (lines 280–285). The answer checkpoint, run commit and evidence updates use the same helper (lines 382, 429–430, 466 and 479). The canonical intent store uses schema-parsed maps and ordinary empty objects at `src/lib/product-intent-store.ts:126–130` and `Object.fromEntries` on writes at lines 212–213. The parsed canonical product and receipt maps retain `Object.prototype` under the installed Zod 4.6.7.

`test/infra/product-research-refuses-a-product-id-that-names-a-prototype-key.test.ts` exercises research run and direct intent read, including refusal before store access and valid research replay. Evaluation history is exercised separately in `test/infra/product-evaluation.test.ts`, including malformed-ID refusal at line 141. The verdict describes the alert’s placement on the historical product-ID path and the validation on the traced lookups.
