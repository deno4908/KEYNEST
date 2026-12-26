"""Plan a bounded chat upload context; preserve inherited proxy and WAF rules."""
import glob
from pathlib import Path
import re

UPLOAD_PATTERN = r'^/api/(?:order|product|thread)-chat/[0-9a-f-]{36}/attachments/[0-9a-f-]{36}/?$'
UPLOAD_MARKER = '# KEYNEST scoped chat upload limits v1'
UPLOAD_BYTES = 8388608 + 16384
UPLOAD_LIMITS = f'SecRequestBodyLimit {UPLOAD_BYTES}\nSecRequestBodyNoFilesLimit {UPLOAD_BYTES}'


# Same tokenizer/tree representation as the existing Studio Nginx tooling.
def nodes(text):
    pattern = r'''\#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\$\{[^}]+\}|[{};]|[^\s{};\#]+'''
    parts = [(m.group(), m.start(), m.end()) for m in re.finditer(pattern, text) if not m.group().startswith('#')]
    def read(index, nested=False):
        result = []
        while index < len(parts):
            if parts[index][0] == '}':
                if not nested:
                    raise ValueError('NGINX_PARSE')
                return result, index + 1
            start = index
            while index < len(parts) and parts[index][0] not in (';', '{', '}'):
                index += 1
            if index == len(parts) or index == start:
                raise ValueError('NGINX_PARSE')
            delimiter = parts[index]
            args = [p[0].strip('"\'') for p in parts[start:index]]
            if delimiter[0] == '{':
                children, following = read(index + 1, True)
                result.append(dict(args=args, children=children, start=parts[start][1], body_start=delimiter[2], end=parts[following-1][2]))
                index = following
            elif delimiter[0] == ';':
                result.append(dict(args=args, children=[], start=parts[start][1], body_start=None, end=delimiter[2]))
                index += 1
            else:
                raise ValueError('NGINX_PARSE')
        if nested:
            raise ValueError('NGINX_PARSE')
        return result, index
    return read(0)[0]


def walk(tree):
    for node in tree:
        yield node
        yield from walk(node['children'])


def managed_inline(text):
    def check(tree, parent=None):
        for node in tree:
            if node['args'][:1] == ['modsecurity_rules']:
                if parent is None or parent['args'] != ['location', '~*', UPLOAD_PATTERN] or node['args'] != ['modsecurity_rules', UPLOAD_LIMITS]:
                    raise ValueError('INLINE_MODSEC_REQUIRES_REVIEW')
            check(node['children'], node)
    check(nodes(text))


def require_upload_context(text):
    locations = [node for node in walk(nodes(text)) if node['args'] == ['location', '~*', UPLOAD_PATTERN]]
    if len(locations) != 1 or text.count(UPLOAD_MARKER) != 1:
        raise ValueError('MANAGED_UPLOAD_CONTEXT_REQUIRES_REVIEW')
    children = [node['args'] for node in locations[0]['children']]
    if ['client_max_body_size', str(UPLOAD_BYTES)] not in children or ['modsecurity_rules', UPLOAD_LIMITS] not in children:
        raise ValueError('MANAGED_UPLOAD_LIMIT_REQUIRES_REVIEW')
    managed_inline(text)


def upload_location(proxy):
    return ('\n    ' + UPLOAD_MARKER + '\n    location ~* "' + UPLOAD_PATTERN + '" {\n'
            + f'        client_max_body_size {UPLOAD_BYTES};\n'
            + "        modsecurity_rules '" + UPLOAD_LIMITS + "';\n"
            + '        ' + proxy + '\n    }\n')


def expand(text, files, prefix, stack=()):
    edits = []
    for node in walk(nodes(text)):
        if node['args'][:1] != ['include']:
            continue
        if len(node['args']) != 2 or '$' in node['args'][1]:
            raise ValueError('DYNAMIC_NGINX_INCLUDE_REQUIRES_REVIEW')
        pattern = Path(node['args'][1])
        if not pattern.is_absolute():
            pattern = prefix / pattern
        matches = sorted(Path(p).resolve() for p in glob.glob(str(pattern)))
        if not matches and not glob.has_magic(str(pattern)):
            raise ValueError('NGINX_INCLUDE_MISSING')
        values = []
        for path in matches:
            if path not in files or path in stack or len(stack) > 25:
                raise ValueError('NGINX_INCLUDE_GRAPH_REQUIRES_REVIEW')
            values.append(expand(files[path], files, prefix, stack + (path,)))
        edits.append((node['start'], node['end'], '\n'.join(values)))
    for start, end, value in sorted(edits, reverse=True):
        text = text[:start] + value + text[end:]
    return text


def plan_uploads(files, main):
    prefix = main.parent
    targets = []
    for path, text in files.items():
        for node in walk(nodes(text)):
            if node['args'] != ['server']:
                continue
            names = [v for child in node['children'] if child['args'][:1] == ['server_name'] for v in child['args'][1:]]
            tls = any(child['args'][:1] == ['listen'] and any(v == '443' or v.endswith(':443') for v in child['args'][1:]) for child in node['children'])
            if 'keynest.store' in names and tls:
                targets.append((path, node))
    if len(targets) != 1:
        raise ValueError('ONE_WEB_TLS_SERVER_REQUIRED')
    site, server = targets[0]
    if not site.is_relative_to(prefix):
        raise ValueError('SITE_OUTSIDE_NGINX')
    text = files[site]
    if UPLOAD_MARKER in text:
        require_upload_context(text)
        return {}, expand(files[main], files, prefix, (main,))
    # Prefer the longest literal prefix proxy; don't compete with an existing
    # regex or nested location and don't copy rewrites into another context.
    samples = [f'/api/{kind}-chat/11111111-1111-4111-8111-111111111111/attachments/22222222-2222-4222-8222-222222222222'
               for kind in ('order', 'product', 'thread')]
    prefixes = []
    for node in server['children']:
        args = node['args']
        if args[:1] != ['location']:
            continue
        if len(args) == 3 and args[1] in ('~', '~*'):
            try:
                if any(re.search(args[2], sample, re.I if args[1] == '~*' else 0) for sample in samples):
                    raise ValueError('UPLOAD_REGEX_ROUTE_REQUIRES_REVIEW')
            except re.error:
                raise ValueError('UPLOAD_REGEX_ROUTE_REQUIRES_REVIEW') from None
        literal = args[1] if len(args) == 2 else args[2] if len(args) == 3 and args[1] == '^~' else None
        if literal and literal.startswith('/') and any(sample.startswith(literal) for sample in samples):
            if not all(sample.startswith(literal) for sample in samples):
                raise ValueError('UPLOAD_PROXY_SPLIT_REQUIRES_REVIEW')
            prefixes.append((len(literal), node))
    if not prefixes:
        raise ValueError('UPLOAD_PROXY_LOCATION_NOT_FOUND')
    parent = max(prefixes, key=lambda value: value[0])[1]
    body = expand(text[parent['body_start']:parent['end']-1], files, prefix)
    descendants = list(walk(nodes(body)))
    if any(n['args'][0] in ('include', 'location', 'rewrite', 'try_files', 'alias', 'return', 'internal') for n in descendants):
        raise ValueError('UPLOAD_PROXY_LAYOUT_REQUIRES_REVIEW')
    if any(n['args'] == ['modsecurity', 'off'] for n in descendants):
        raise ValueError('UPLOAD_WAF_DISABLED')
    proxies = [n for n in descendants if n['args'][:1] == ['proxy_pass']]
    if len(proxies) != 1 or proxies[0]['args'] != ['proxy_pass', 'http://127.0.0.1:3001']:
        raise ValueError('UPLOAD_PROXY_REQUIRES_REVIEW')
    proxy = body[proxies[0]['start']:proxies[0]['end']]
    updated = text[:parent['body_start']] + upload_location(proxy) + text[parent['body_start']:]
    changed = {site: updated}
    candidate = expand(files[main], {**files, **changed}, prefix, (main,))
    managed_inline(candidate)
    return changed, candidate


def replace_rules_root(text, original, candidate):
    edits = []
    for node in walk(nodes(text)):
        if node['args'][:1] == ['modsecurity_rules_file'] and len(node['args']) == 2 and Path(node['args'][1]).resolve() == Path(original).resolve():
            edits.append((node['start'], node['end'], f'modsecurity_rules_file "{candidate}";'))
    if not edits:
        raise ValueError('CANDIDATE_WAF_ROOT_NOT_FOUND')
    for start, end, value in sorted(edits, reverse=True):
        text = text[:start] + value + text[end:]
    return text
