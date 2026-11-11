---
topic: networking/tls
concepts: [tls.handshake, tls.certificates]
source: sample
---

# TLS

> Note: sample content, see `notes/networking/dns.md`.

## Handshake

In a TLS 1.3 handshake the client sends a ClientHello with its supported cipher suites and a key
share. The server replies with its own key share, its certificate and a signature proving it holds
the certificate's private key. Both sides derive the same session keys from the key exchange
(ephemeral Diffie-Hellman), so a later leak of the server's long-term key does not expose past
sessions (**forward secrecy**). A full handshake takes one round trip.

## Certificates

A certificate binds a public key to one or more names (listed in the Subject Alternative Name
field) and is signed by a certificate authority. Clients check that the requested hostname appears
in the SAN list, that the certificate is within its validity dates, and that it chains to a trusted
root through any intermediate certificates the server sends. A missing intermediate is a common
misconfiguration: some clients cope by fetching it, others fail.

When a hostname moves to a new server, that server needs a valid certificate for the name before
DNS points at it, or clients that reach it get a certificate error.
