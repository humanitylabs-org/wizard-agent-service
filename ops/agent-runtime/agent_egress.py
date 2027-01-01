"""The one way out for an agent with an access level (issue 1089): HTTPS to any public name, and nothing of this box.

Runs the restricted runtime's reviewed proxy (restricted-agent/sidecars/egress.py) without its list of sites: an agent
that researches needs the whole web. What stays is what keeps it off the box: only CONNECT to port 443 with TLS for the
name asked for, never an address, and never a name that leads to a private, loopback, tailnet or link-local address.
EGRESS_DENY adds this box's own public addresses, where its apps may listen too.

Sent to `python -c` with the sidecar sources as arguments: hostname_policy, upstream_dns, egress.
"""
import asyncio
import ipaddress
import os
import sys
import types


def load(sources):
    for name, source in zip(("hostname_policy", "upstream_dns", "egress"), sources):
        module = sys.modules[name] = types.ModuleType(name)
        module.__file__ = f"/srv/{name}.py"
        exec(compile(source, module.__file__, "exec"), module.__dict__)   # noqa: S102  (this repo's own files)
    return sys.modules["egress"]


def open_to_public(egress, deny):
    """Any public name instead of the list; `deny` are addresses that are public and still this box."""
    denied, vetted = {ipaddress.ip_address(item) for item in deny.split()}, egress.public_addresses

    def addresses(host):
        found = vetted(host)
        if any(ipaddress.ip_address(item) in denied for item in found):
            raise PermissionError("resolves to this box")
        return found
    egress.host_allowed, egress.public_addresses = egress.valid_hostname, addresses
    return egress


if __name__ == "__main__":
    asyncio.run(open_to_public(load(sys.argv[1:4]), os.environ.get("EGRESS_DENY", "")).main())
