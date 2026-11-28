Scaffold a new client config pack for Backburner.

Ask for: business name, vertical (trades, clinic, other), state and timezone, service area postcodes,
CRM (GoHighLevel or HubSpot), field-service tool, SMS adapter (GoHighLevel or Twilio), sending windows,
price book and quoting guardrails, emergency and handover rules, on-call contact.

Then:
1. Add a `client_config` seed row and a prompt pack modelled on the existing ones.
2. Add credential stubs for the chosen vendors (never real secrets).
3. Add eval cases for the vertical's guardrails.
4. Fill in `docs/client/` templates for the new client.
5. Run the tests and the workflow lint, and report what still needs the client's input (see the access checklist).
