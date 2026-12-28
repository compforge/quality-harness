// The executor needs only the Python standard library. All caller input travels over stdin.
export const DNS_SCRIPT = String.raw`
import errno, ipaddress, json, os, socket, struct, sys, time

q = json.load(sys.stdin)
host = q["host"]
family, kind = (socket.AF_INET, 1) if q["recordType"] == "A" else (socket.AF_INET6, 28)
start = time.monotonic()
budget = q["timeoutMs"] / 1000
# Leave time for executor startup and returning a socket timeout as evidence.
deadline = start + budget - min(0.2, budget / 4)

RESOLV_CONF_LIMIT = 8192

def configuration(result):
    system = q["transport"] == "system"
    explicit = q.get("resolver")
    snapshot = bytearray()
    try:
        with open("/etc/resolv.conf", "rb") as config:
            if system or explicit:
                snapshot = config.read(RESOLV_CONF_LIMIT + 1)
            else:
                selected = select_resolver(config, snapshot)
    except OSError:
        if not system and not explicit:
            raise
    else:
        result["resolvConf"] = snapshot[:RESOLV_CONF_LIMIT].decode("utf-8", errors="replace")
        if len(snapshot) > RESOLV_CONF_LIMIT:
            result["resolvConfTruncated"] = True
    if system:
        return None, [host]
    if explicit:
        return explicit, [host.rstrip(".")]
    return selected

def select_resolver(lines, snapshot):
    server, suffixes, ndots = None, [], 1
    for raw in lines:
        # Only the returned evidence is bounded. Later directives can still affect the query.
        snapshot.extend(raw[:RESOLV_CONF_LIMIT + 1 - len(snapshot)])
        line = raw.decode("ascii", errors="ignore")
        fields = line.split("#")[0].split(";")[0].split()
        if len(fields) < 2:
            continue
        if fields[0] == "nameserver" and server is None:
            server = {"host": str(ipaddress.ip_address(fields[1])), "port": 53}
        elif fields[0] in ("domain", "search"):
            suffixes = fields[1:7] if fields[0] == "search" else fields[1:2]
        elif fields[0] == "options":
            for option in fields[1:]:
                if option.startswith("ndots:") and option[6:].isdigit():
                    ndots = min(15, int(option[6:]))
    if not server:
        raise RuntimeError("No DNS resolver configured")
    if host.endswith("."):
        return server, [host[:-1]]
    names = [host] if host.count(".") >= ndots else []
    for suffix in suffixes:
        name = (host + "." + suffix).rstrip(".")
        if len(name) <= 253 and all(0 < len(label) <= 63 for label in name.split(".")):
            names.append(name)
    return server, list(dict.fromkeys(names + [host]))

def arm(sock):
    left = deadline - time.monotonic()
    if left <= 0:
        raise TimeoutError()
    sock.settimeout(left)

def read_exact(sock, size):
    data = bytearray()
    while len(data) < size:
        arm(sock)
        chunk = sock.recv(size - len(data))
        if not chunk:
            raise ConnectionResetError(errno.ECONNRESET, "short DNS frame")
        data.extend(chunk)
    return bytes(data)

def exchange(server, request):
    tcp = q["transport"] == "tcp"
    af = socket.AF_INET6 if ":" in server["host"] else socket.AF_INET
    with socket.socket(af, socket.SOCK_STREAM if tcp else socket.SOCK_DGRAM) as sock:
        arm(sock)
        sock.connect((server["host"], server["port"]))
        arm(sock)
        if tcp:
            sock.sendall(struct.pack("!H", len(request)) + request)
            size, = struct.unpack("!H", read_exact(sock, 2))
            return read_exact(sock, size)
        sock.send(request)
        arm(sock)
        return sock.recv(65535)

# Only follow backwards compression pointers, with a bounded number of labels and jumps.
def read_name(data, offset):
    labels, end = [], None
    for _ in range(128):
        size = data[offset]
        if size == 0:
            return b".".join(labels).lower(), end or offset + 1
        if size >= 192:
            pointer = ((size & 63) << 8) | data[offset + 1]
            if pointer < 12 or pointer >= offset:
                raise ValueError()
            end = end or offset + 2
            offset = pointer
        elif size <= 63:
            labels.append(data[offset+1:offset+1+size])
            offset += 1 + size
        else:
            raise ValueError()
    raise ValueError()

def lookup(server, name):
    if not server:
        info = socket.getaddrinfo(name, None, family, socket.SOCK_STREAM)
        return [a[4][0] for a in info], None
    transaction = os.urandom(2)
    labels = b"".join(bytes([len(label)]) + label.encode("ascii") for label in name.split("."))
    question = labels + b"\0" + struct.pack("!HH", kind, 1)
    request = transaction + struct.pack("!5H", 256, 1, 0, 0, 0) + question
    data = exchange(server, request)
    flags, questions, answers = struct.unpack_from("!HHH", data, 2)
    if (data[:2] != transaction or flags & 0xf800 != 0x8000 or len(data) < 12 or
            questions != 1 or data[12:12+len(question)].lower() != question.lower()):
        raise ValueError()
    if flags & 512:
        return [], "TRUNCATED"
    code = flags & 15
    if code:
        return [], {1:"FORMERR", 2:"SERVFAIL", 3:"NXDOMAIN", 4:"NOTIMP", 5:"REFUSED"}.get(code, "RCODE_" + str(code))
    offset = 12 + len(question)
    aliases, records = {}, {}
    for _ in range(answers):
        owner, offset = read_name(data, offset)
        rtype, cls, _, size = struct.unpack_from("!HHIH", data, offset)
        offset += 10
        end = offset + size
        if end > len(data):
            raise ValueError()
        if cls == 1 and rtype == 5:
            aliases[owner], after = read_name(data, offset)
            if after != end:
                raise ValueError()
        elif cls == 1 and rtype == kind:
            records.setdefault(owner, []).append(socket.inet_ntop(family, data[offset:end]))
        offset = end
    owner = name.lower().encode("ascii")
    for _ in range(len(aliases) + 1):
        if owner not in aliases:
            return records.get(owner, []), None
        owner = aliases[owner]
    raise ValueError()

result = {"addresses": [], "attempts": []}
server, names = configuration(result)
if server:
    result["resolver"] = server
for name in names:
    attempt = {"name": name}
    result["attempts"].append(attempt)
    try:
        addresses, error = lookup(server, name)
        if addresses:
            result["addresses"] = list(dict.fromkeys(addresses))[:8]
            break
        error = error or "NODATA"
    except (TimeoutError, socket.timeout):
        error = "TIMEOUT"
    except socket.gaierror as exc:
        error = next((key for key in dir(socket) if key.startswith("EAI_") and getattr(socket, key) == exc.errno), "EAI_FAIL")
    except OSError as exc:
        error = errno.errorcode.get(exc.errno, "SOCKET_ERROR")
    except (ValueError, IndexError, struct.error):
        error = "INVALID_RESPONSE"
    attempt["error"] = error
    if error not in ("NXDOMAIN", "NODATA"):
        break
result["elapsedMs"] = round((time.monotonic() - start) * 1000, 3)
print(json.dumps(result))
`;
