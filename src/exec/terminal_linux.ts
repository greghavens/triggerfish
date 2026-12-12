/** @module exec/terminal_linux */

/** Fixed Linux bootstrap programs, embedded for both Deno and compiled releases. */
export const prepareTerminal = String.raw`
import os, sys, resource, select, termios, signal, struct, fcntl
# Keep only the three protocol descriptors even under socket activation.
os.closerange(3,2147483647)
network = "network" in sys.argv[1:]
project = "project" in sys.argv[1:]
sealed = "seal" in sys.argv[1:]
proxy = sys.argv[sys.argv.index("proxy")+1] if "proxy" in sys.argv else ""

# Capture precisely the system Python modules needed by the inner PTY bridge,
# before importing the host-only manifest builder and seccomp compiler.
modules = {m.__file__ for m in sys.modules.values() if getattr(m, "__file__", None)}
import ctypes, errno, re, stat, subprocess
import urllib.request, json, ssl, http.client, socket
checkout = next((json.loads(arg[9:]) for arg in sys.argv[4:]
                 if arg.startswith("checkout=")), None)

def system_file(path, roots):
    real = os.path.realpath(path)
    if not any(real.startswith(root + "/") for root in roots):
        raise ValueError("unexpected system runtime")
    file = os.stat(real)
    if not stat.S_ISREG(file.st_mode):
        raise ValueError("invalid system runtime")
    node = real
    while node != "/":
        st = os.stat(node)
        if st.st_uid != 0 or st.st_mode & 0o022:
            raise ValueError("untrusted runtime path")
        node = os.path.dirname(node)
    return real

bin_roots = ("/usr/bin",)
lib_roots = ("/usr/lib", "/usr/lib64", "/lib", "/lib64")
bwrap = system_file("/usr/bin/bwrap", bin_roots)
ldd = system_file("/usr/bin/ldd", bin_roots)
mounts = {}
elf = set()

def add(src, dst, roots):
    real = system_file(src, roots)
    mounts[dst] = real
    return real

for name in ("python3","sh","cat","ls","stty","tty","sleep","env","id","head","tail",
             "pwd","printf","wc","mkdir","rm","touch","sort","grep","sed","tr"):
    dest = "/usr/bin/" + name
    elf.add(add(dest, dest, bin_roots))
# Editors and pagers use distro executables and individual terminal definitions.
# Each installation may supply a different subset of these optional commands.
optional = {}
for name in ("bash","vi","vim","less","sqlite3","awk",*(("git",) if checkout else ())):
    dest = "/usr/bin/" + name
    try:
        real = system_file(dest,bin_roots)
        with open(real,"rb") as candidate:
            if candidate.read(4) == b"\x7fELF":
                optional.setdefault(real,[]).append(dest)
    except (OSError,ValueError):
        pass
for term in ("xterm-256color","xterm","vt100","dumb"):
    for base in ("/usr/share/terminfo","/usr/lib/terminfo","/lib/terminfo"):
        found = False
        for component in (term[0],format(ord(term[0]),"x")):
            source = base + "/" + component + "/" + term
            if os.path.isfile(source):
                add(source,"/usr/share/terminfo/"+term[0]+"/"+term,("/usr/share/terminfo",*lib_roots))
                found = True
                break
        if found:
            break
for dest in modules:
    if not dest.startswith(("/usr/lib/", "/usr/lib64/")) or "/site-packages/" in dest:
        raise ValueError("unexpected Python runtime")
    real = add(dest, dest, lib_roots)
    if real.endswith(".so"):
        elf.add(real)

# A network-enabled terminal needs name resolution and trusted roots. These are
# read-only host files, not a writable network configuration surface.
dir_mounts = []
if network:
    for dest in ("/etc/resolv.conf","/etc/hosts","/etc/nsswitch.conf","/etc/gai.conf"):
        try:
            real = os.path.realpath(dest)
            if project and dest == "/etc/resolv.conf" and real in (
                "/run/systemd/resolve/stub-resolv.conf", "/run/systemd/resolve/resolv.conf",
            ) and os.path.isfile(real):
                mounts[dest] = real
            else:
                add(dest, dest, ("/etc",))
        except (OSError,ValueError):
            pass
    for dest in ("/etc/ssl","/etc/ca-certificates","/etc/pki","/etc/crypto-policies"):
        if os.path.isdir(dest):
            dir_mounts.append(dest)
    for major in ("/usr/lib/python3.12","/usr/lib64/python3.12","/usr/lib/python3.13","/usr/lib64/python3.13","/usr/lib/python3.14","/usr/lib64/python3.14"):
        if os.path.isdir(major):
            dir_mounts.append(major)
    for dest in ("/usr/lib64","/usr/lib"):
        if os.path.isdir(dest):
            dir_mounts.append(dest)
if checkout and os.path.isdir("/usr/libexec/git-core"):
    dir_mounts.append("/usr/libexec/git-core")

# ldd inspects only root-owned system executables and extension modules above.
# Preserve the SONAME path used by the loader without sharing library directories.
def dependencies(program):
    files = {}
    listing = subprocess.check_output([ldd, program], env={"PATH":"/usr/bin","LC_ALL":"C"},
                                      cwd="/", stderr=subprocess.DEVNULL, text=True)
    for line in listing.splitlines():
        if "not found" in line:
            raise ValueError("unavailable runtime library")
        m = re.search(r'(?:^\s*|=>\s+)(/[^\s]+)\s+\(0x', line)
        if m:
            source = m.group(1)
            dest = "/usr" + source if source.startswith(("/lib/", "/lib64/")) else source
            files[dest] = system_file(source,lib_roots)
    return files

for program in sorted(elf):
    mounts.update(dependencies(program))
for program, aliases in optional.items():
    try:
        mounts.update(dependencies(program))
        for dst in aliases:
            mounts[dst] = program
    except (OSError,ValueError,subprocess.CalledProcessError):
        pass

# Compile a default-deny filter for the native ABI. Both the bridge and shell
# inherit it. No socket family, io_uring, mount, ptrace, setns or unshare API.
if os.uname().machine not in ("x86_64", "aarch64"):
    raise ValueError("unsupported terminal ABI")
lib = ctypes.CDLL("libseccomp.so.2")
u32 = ctypes.c_uint32
ptr = ctypes.c_void_p
lib.seccomp_init.argtypes = [u32]
lib.seccomp_init.restype = ptr
lib.seccomp_syscall_resolve_name.argtypes = [ctypes.c_char_p]
lib.seccomp_rule_add_array.argtypes = [ptr,u32,ctypes.c_int,ctypes.c_uint,ptr]
lib.seccomp_export_bpf.argtypes = [ptr,ctypes.c_int]
lib.seccomp_release.argtypes = [ptr]
allow = 0x7fff0000
ctx = lib.seccomp_init(0x00050000 | errno.EPERM)
if not ctx:
    raise ValueError("seccomp unavailable")
class Compare(ctypes.Structure):
    _fields_ = [("arg",ctypes.c_uint),("op",ctypes.c_uint),
                ("mask",ctypes.c_uint64),("value",ctypes.c_uint64)]
def rule(name, action=allow, comparison=None):
    nr = lib.seccomp_syscall_resolve_name(name.encode("ascii"))
    if nr >= 0 and lib.seccomp_rule_add_array(ctx, action, nr, int(comparison is not None),
            ctypes.byref(comparison) if comparison is not None else None) != 0:
        raise ValueError("seccomp rule failed")

for name in """
    read write readv writev pread64 pwrite64 lseek close close_range open openat
    stat fstat lstat newfstatat statx statfs fstatfs getdents getdents64
    access faccessat faccessat2 readlink readlinkat getcwd chdir fchdir
    fcntl dup dup2 dup3 pipe pipe2
    mmap mprotect munmap mremap madvise brk arch_prctl rseq futex futex_waitv
    set_tid_address set_robust_list get_robust_list
    rt_sigaction rt_sigprocmask rt_sigreturn rt_sigsuspend rt_sigpending
    rt_sigtimedwait sigaltstack kill tgkill restart_syscall
    getpid getppid gettid getuid geteuid getgid getegid getgroups
    getpgrp getpgid getsid setpgid setsid
    getrlimit setrlimit getrusage times uname
    gettimeofday clock_gettime clock_getres nanosleep clock_nanosleep
    poll ppoll select pselect6 epoll_create1 epoll_ctl epoll_wait epoll_pwait
    getrandom sched_getaffinity sched_yield
    fork vfork execve wait4 waitid exit exit_group
    mkdir mkdirat rmdir unlink unlinkat rename renameat renameat2
    chmod fchmod fchmodat umask ftruncate truncate utimensat fsync fdatasync
    symlink symlinkat link linkat flock
""".split():
    rule(name)
if network:
    for name in """
        socket connect bind listen accept accept4 shutdown
        sendto recvfrom sendmsg recvmsg sendmmsg recvmmsg
        getsockname getpeername setsockopt getsockopt socketpair
    """.split():
        rule(name)
# Terminal ioctls only. TIOCSTI (input injection) and TIOCLINUX are excluded.
requests = {0x802c542a,0x402c542b,0x402c542c,0x402c542d,0x80045430,0x40045431,0x5441,0x5451,0x5450}
for key in ("TCGETS","TCSETS","TCSETSW","TCSETSF","TCGETA","TCSETA","TCSETAW","TCSETAF",
            "TIOCGWINSZ","TIOCSWINSZ","TIOCSCTTY","TIOCNOTTY","TIOCGPGRP","TIOCSPGRP",
            "TIOCGSID","FIONREAD","FIONBIO","TCFLSH","TCXONC","TCSBRK","TIOCGPTPEER"):
    if hasattr(termios,key):
        requests.add(getattr(termios,key))
for request in requests:
    rule("ioctl",comparison=Compare(1,4,request,0))
for option in (2,3,15,16,21,27,39): # safe queries and PR_SET_NAME
    rule("prctl",comparison=Compare(0,4,option,0))
rule("prlimit64",comparison=Compare(0,4,0,0))
# Report xattrs unsupported. Coreutils can list files without disclosing
# extended metadata on read-only host runtime mounts.
for name in ("getxattr","lgetxattr","fgetxattr","listxattr","llistxattr","flistxattr"):
    rule(name,0x00050000 | errno.ENOTSUP)
rule("fchmodat2",0x00050000 | errno.ENOSYS)
# Only ordinary fork/thread flags are available. In particular no namespace
# creation and no CLONE_PARENT. clone3 falls back to checked clone in glibc.
ordinary_clone_flags = 0xff | 0x100 | 0x200 | 0x400 | 0x800 | 0x4000 | 0x10000 | 0x40000 | 0x80000 | 0x100000 | 0x200000 | 0x1000000
rule("clone", comparison=Compare(0,7,0xffffffffffffffff ^ ordinary_clone_flags,0))
rule("clone3", 0x00050000 | errno.ENOSYS)
fd = os.memfd_create("terminal-filter", 0)
if lib.seccomp_export_bpf(ctx,fd) != 0:
    raise ValueError("cannot export seccomp")
lib.seccomp_release(ctx)
os.lseek(fd,0,os.SEEK_SET)
os.set_inheritable(fd,True)

# Child processes cannot widen affinity (the seccomp allowlist excludes it).
os.sched_setaffinity(0,{min(os.sched_getaffinity(0))})
# Sealed terminals (Tor egress) get a fresh netns the gateway attaches a
# veth to; plain network terminals share the host netns as before, and
# offline terminals keep the loopback-only namespace.
# A live checkout retains the gateway's filesystem ownership in the new
# user namespace. Snapshot terminals continue to use the synthetic identity.
uid, gid = (os.getuid(), os.getgid()) if checkout else (65534,65534)
args = [bwrap,"--unshare-cgroup-try","--unshare-user","--unshare-pid",*("" if network and not sealed else ["--unshare-net"]),"--unshare-ipc","--unshare-uts",
        "--disable-userns","--assert-userns-disabled","--uid",str(uid),"--gid",str(gid),
        "--cap-drop","ALL","--new-session","--die-with-parent","--as-pid-1",
        "--clearenv","--hostname","terminal","--symlink","usr/bin","/bin",
        "--symlink","usr/lib","/lib","--symlink","usr/lib64","/lib64"]
if checkout:
    args.extend(("--setenv","TF_TERMINAL_UID",str(uid),"--setenv","TF_TERMINAL_GID",str(gid)))
for dst, src in sorted(mounts.items()):
    args.extend(("--ro-bind",src,dst))
for dst in dir_mounts:
    args.extend(("--ro-bind",dst,dst))
if proxy:
    for key in ("HTTP_PROXY","HTTPS_PROXY","http_proxy","https_proxy"):
        args.extend(("--setenv",key,proxy))
    args.extend(("--setenv","NO_PROXY","127.0.0.1,localhost"))
args.extend(("--dev","/dev","--size","4194304","--tmpfs","/dev/shm",
             "--remount-ro","/dev","--size","50331648" if project else "16777216","--tmpfs","/tmp"))
if checkout:
    for path in (checkout["repository"],checkout.get("commonGitDirectory")):
        if path:
            args.extend(("--bind",path,path))
args.extend(("--chdir",checkout["cwd"] if checkout else "/tmp","--remount-ro","/",
             "--seccomp",str(fd),"--","/usr/bin/python3","-I","-S","-B","-c",*sys.argv[1:]))
os.execve(bwrap,args,{})
`;

export const runTerminal = String.raw`
import os, sys, resource, select, termios, signal, struct, fcntl
# Keep only the three protocol descriptors even under socket activation.
os.closerange(3,2147483647)

def limit(which, value):
    resource.setrlimit(which, (value,value))

# PID 1 exiting tears down every descendant, including detached sessions.
if (os.getpid() != 1 or os.getuid() != int(os.environ.get("TF_TERMINAL_UID","65534"))
        or ("TF_TERMINAL_GID" in os.environ
            and os.getgid() != int(os.environ["TF_TERMINAL_GID"]))):
    sys.exit(125)
limit(resource.RLIMIT_CORE,0)
limit(resource.RLIMIT_FSIZE,(32 if "project" in sys.argv[4:] else 8)*1024*1024)
limit(resource.RLIMIT_AS,64*1024*1024)
limit(resource.RLIMIT_NOFILE,48)
limit(resource.RLIMIT_NPROC,16)
limit(resource.RLIMIT_CPU,45)
limit(resource.RLIMIT_MEMLOCK,0)
os.umask(0o077)
def exact(size):
    data = bytearray()
    while len(data) < size:
        chunk = os.read(0,size-len(data))
        if not chunk:
            sys.exit(125)
        data.extend(chunk)
    return bytes(data)

os.write(2,b"R")
size = int.from_bytes(exact(4),"big")
if size > 8192:
    sys.exit(125)
command = exact(size).decode("utf-8")
if "project" in sys.argv[4:] and not any(arg.startswith("checkout=") for arg in sys.argv[4:]):
    def project_entry():
        length, size, mode = struct.unpack(">HIH",exact(8))
        if length > 4096 or mode > 0o777:
            sys.exit(125)
        path = exact(length).decode("utf-8")
        if path and any(part in ("",".","..") or part.lower() == ".git" or
                        "\\" in part or "\0" in part for part in path.split("/")):
            sys.exit(125)
        return path,size,mode

    directories,files = struct.unpack(">II",exact(8))
    if directories + files > 16000:
        sys.exit(125)
    os.mkdir("/tmp/project",0o700)
    os.chdir("/tmp/project")
    for _ in range(directories):
        path,size,mode = project_entry()
        if not path or size:
            sys.exit(125)
        os.makedirs(path,exist_ok=True)
    remaining = 32*1024*1024
    for _ in range(files):
        path,size,mode = project_entry()
        if not path or size > remaining:
            sys.exit(125)
        remaining -= size
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent,exist_ok=True)
        with open(path,"xb",buffering=0) as output:
            while size:
                chunk = exact(min(size,32768))
                while chunk:
                    chunk = chunk[output.write(chunk):]
                size -= min(size,32768)
            os.fchmod(output.fileno(),0o600 | (mode & 0o111))
    directory,size,mode = project_entry()
    if size:
        sys.exit(125)
    if directory:
        os.chdir(directory)
proxy = sys.argv[sys.argv.index("proxy")+1] if "proxy" in sys.argv else ""
child_env = {"TERM":"xterm-256color","HOME":"/tmp","PATH":"/usr/bin:/bin"}
if "network" in sys.argv:
    if proxy:
        keys = ("HTTP_PROXY","HTTPS_PROXY","http_proxy","https_proxy")
        if "seal" in sys.argv:
            # The sealed namespace has no route except to the egress proxy;
            # ALL_PROXY covers tools that only read the generic variable.
            keys = keys + ("ALL_PROXY",)
        for key in keys:
            child_env[key] = proxy
        child_env["NO_PROXY"] = "127.0.0.1,localhost"
    child_env["SSL_CERT_FILE"] = "/etc/ssl/certs/ca-certificates.crt"
read_ack, write_ack = os.pipe2(os.O_CLOEXEC)
signal.signal(signal.SIGINT,signal.SIG_IGN)
pid,master = os.forkpty()
if pid == 0:
    try:
        os.close(read_ack)
        fcntl.ioctl(0,termios.TIOCSWINSZ,struct.pack("HHHH",int(sys.argv[1]),int(sys.argv[2]),0,0))
        signal.signal(signal.SIGINT,signal.SIG_DFL)
        signal.signal(signal.SIGPIPE,signal.SIG_DFL)
        os.execve("/bin/sh",["sh","-c",command] if command else ["sh","-i"],child_env)
    except BaseException:
        os.write(write_ack,b"F")
        os._exit(125)

os.close(write_ack)
if os.read(read_ack,1):
    sys.exit(125)
os.close(read_ack)
os.write(2,b"C")
os.set_blocking(master,False)
os.set_blocking(1,False)
frames = bytearray()
pending_in = bytearray()
pending_out = bytearray()
remaining = int(sys.argv[3])
exit_code = None
eof = False
while True:
    while True:
        try:
            child, status = os.waitpid(-1,os.WNOHANG)
        except ChildProcessError:
            break
        if not child:
            break
        if child == pid:
            status = os.waitstatus_to_exitcode(status)
            exit_code = 128-status if status < 0 else status
    # Drain buffered kernel output after the foreground command exits. Never
    # wait for EOF from a detached descendant still holding the PTY slave.
    read_fds = ([master] if not eof and len(pending_out) < 65536 else [])
    if exit_code is None and not eof and len(pending_in) < 65536:
        read_fds.append(0)
    write_fds = ([1] if pending_out else []) + ([master] if pending_in and not eof else [])
    rd, wr, _ = select.select(read_fds,write_fds,[],0 if exit_code is not None and not pending_out else 0.05)
    if master in rd:
        try:
            data = os.read(master,8192)
        except OSError as err:
            if err.errno != 5:
                raise
            data = b""
        eof = not data
        remaining -= len(data)
        if remaining < 0:
            os.write(2,b"O")
            sys.exit(125)
        pending_out.extend(data)
    if 1 in wr:
        del pending_out[:os.write(1,pending_out)]
    if exit_code is not None and not pending_out and (eof or master not in rd):
        sys.exit(exit_code)
    if 0 in rd:
        data = os.read(0,8192)
        if not data: sys.exit(125)
        frames.extend(data)
        while len(frames) >= 4:
            length = struct.unpack_from("!I", frames)[0]
            if length > 65536: sys.exit(125)
            end = 4 + (length or 4)
            if len(frames) < end: break
            if length:
                pending_in.extend(frames[4:end])
            else:
                rows,cols = struct.unpack_from("!HH",frames,4)
                if not (1 <= rows <= 512 and 1 <= cols <= 512): sys.exit(125)
                fcntl.ioctl(master,termios.TIOCSWINSZ,struct.pack("HHHH",rows,cols,0,0))
            del frames[:end]
    if master in wr and pending_in:
        del pending_in[:os.write(master,pending_in)]
`;
