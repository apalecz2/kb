---
topic: networking/dns
concepts: [dns.ttl, dns.caching, dns.migration, dns.record-types]
source: sample
---

# DNS

> Note: this is sample content shipped with the knowledge base so the viewer has something to
> quiz on. Delete it (and the matching concepts and questions) before adding real material.

## Record types

DNS maps names to data using typed resource records. The common ones:

- **A** maps a name to an IPv4 address; **AAAA** maps it to an IPv6 address.
- **CNAME** makes a name an alias of another name. A CNAME cannot coexist with other records at
  the same name, which is why a zone apex (`example.com`) cannot be a CNAME.
- **MX** names the mail servers for a domain, with a priority (lower is preferred).
- **TXT** holds free text, commonly used for domain verification and SPF.

## TTL

Every record carries a **time to live** (TTL) in seconds. It tells resolvers how long they may
keep serving a cached copy before asking the authoritative server again.

- A long TTL (hours to a day) cuts query load and latency, but changes take that long to reach
  everyone.
- A short TTL (30 to 300 seconds) makes changes visible quickly at the cost of more queries.

## Resolver caching

Recursive resolvers (an ISP's or a public one like 1.1.1.1) cache answers for the record's TTL.
Operating systems and browsers keep their own caches as well, so a single lookup may be answered
from any of several layers. Failed lookups are cached too (**negative caching**), for the time set
by the zone's SOA record, so a name queried before it existed can keep failing after it is created.

## Planning a migration

To move a service to a new IP address with minimal disruption:

1. Lower the record's TTL well ahead of time, at least one old TTL before the switch, so caches
   pick up the short value.
2. Switch the record to the new address. Keep the old server running.
3. Wait at least one (short) TTL plus margin, watching traffic drain from the old server.
4. Raise the TTL back to its normal value.

Skipping step 1 means some users keep reaching the old address for up to the old TTL.
