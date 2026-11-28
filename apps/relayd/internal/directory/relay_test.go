package directory

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/cradle/relayd/internal/fabric"
	"github.com/cradle/relayd/internal/membership"
	"github.com/cradle/relayd/internal/relayalloc"
)

func TestRelayVolunteerRoundTripIsIdempotent(t *testing.T) {
	f := newRelayFixture(t)
	donor := f.enrollDevice("node-donor", "Donor Mac")
	f.enrollDevice("node-target", "Studio")
	capacity := relayalloc.Capacity{
		Enabled:           true,
		Endpoints:         []string{"203.0.113.7:8787", "[2001:db8::1]:9000"},
		ByteCap:           10 << 30,
		DurationSeconds:   7200,
		MaxBytesPerSecond: 8 << 20,
		MaxAllocations:    8,
	}
	path := "/v1/nodes/node-donor/relay-capacity"

	status, body := f.call(http.MethodPost, path, capacity, f.ownerHeaders(http.MethodPost, path))
	if status != http.StatusOK {
		t.Fatalf("POST %s status = %d, body = %s", path, status, body)
	}
	if stored := decodeCapacity(t, body); !reflect.DeepEqual(stored, capacity) {
		t.Fatalf("stored capacity = %#v, want %#v", stored, capacity)
	}
	// A retried registration must not change what the donor volunteered.
	status, body = f.call(http.MethodPost, path, capacity, f.ownerHeaders(http.MethodPost, path))
	if status != http.StatusOK {
		t.Fatalf("repeat POST %s status = %d, body = %s", path, status, body)
	}
	if stored := decodeCapacity(t, body); !reflect.DeepEqual(stored, capacity) {
		t.Fatalf("idempotent capacity = %#v, want %#v", stored, capacity)
	}

	status, body = f.call(http.MethodGet, path, nil, f.ownerHeaders(http.MethodGet, path))
	if status != http.StatusOK {
		t.Fatalf("GET %s status = %d, body = %s", path, status, body)
	}
	if stored := decodeCapacity(t, body); !reflect.DeepEqual(stored, capacity) {
		t.Fatalf("read capacity = %#v, want %#v", stored, capacity)
	}

	relay := f.relayState(t, donor, "node-donor")
	if !relay.Enabled || !reflect.DeepEqual(relay.Endpoints, capacity.Endpoints) {
		t.Fatalf("volunteer node relay state = %#v, want %#v", relay, capacity.Endpoints)
	}
	if nonVolunteer := f.relayState(t, donor, "node-target"); nonVolunteer.Enabled || len(nonVolunteer.Endpoints) != 0 {
		t.Fatalf("non-volunteer relay state = %#v, want disabled with no endpoints", nonVolunteer)
	}

	status, body = f.call(http.MethodDelete, path, nil, f.ownerHeaders(http.MethodDelete, path))
	if status != http.StatusNoContent {
		t.Fatalf("DELETE %s status = %d, body = %s", path, status, body)
	}
	status, body = f.call(http.MethodDelete, path, nil, f.ownerHeaders(http.MethodDelete, path))
	if status != http.StatusNoContent {
		t.Fatalf("repeat DELETE %s status = %d, body = %s", path, status, body)
	}
	status, body = f.call(http.MethodGet, path, nil, f.ownerHeaders(http.MethodGet, path))
	if status != http.StatusOK {
		t.Fatalf("GET after DELETE status = %d, body = %s", status, body)
	}
	disabled := decodeCapacity(t, body)
	if disabled.Enabled {
		t.Fatalf("capacity after DELETE = %#v, want disabled", disabled)
	}
	// The donor keeps the limits it chose, so re-enabling is one POST away.
	if disabled.ByteCap != capacity.ByteCap || disabled.DurationSeconds != capacity.DurationSeconds || disabled.MaxAllocations != capacity.MaxAllocations {
		t.Fatalf("capacity after DELETE lost its limits: %#v", disabled)
	}
	if relay := f.relayState(t, donor, "node-donor"); relay.Enabled || len(relay.Endpoints) != 0 {
		t.Fatalf("disabled node relay state = %#v, want disabled with no endpoints", relay)
	}
}

func TestRelayCapacityValidationRejects(t *testing.T) {
	valid := relayalloc.Capacity{
		Enabled:           true,
		Endpoints:         []string{"203.0.113.7:8787"},
		ByteCap:           1 << 30,
		DurationSeconds:   600,
		MaxBytesPerSecond: 1 << 20,
		MaxAllocations:    4,
	}
	cases := []struct {
		name   string
		mutate func(*relayalloc.Capacity)
	}{
		{"no endpoints", func(c *relayalloc.Capacity) { c.Endpoints = nil }},
		{"endpoint without port", func(c *relayalloc.Capacity) { c.Endpoints = []string{"203.0.113.7"} }},
		{"endpoint port zero", func(c *relayalloc.Capacity) { c.Endpoints = []string{"203.0.113.7:0"} }},
		{"endpoint port too large", func(c *relayalloc.Capacity) { c.Endpoints = []string{"203.0.113.7:70000"} }},
		{"endpoint port not numeric", func(c *relayalloc.Capacity) { c.Endpoints = []string{"203.0.113.7:http"} }},
		{"endpoint without host", func(c *relayalloc.Capacity) { c.Endpoints = []string{":8787"} }},
		{"zero byte cap", func(c *relayalloc.Capacity) { c.ByteCap = 0 }},
		{"negative byte cap", func(c *relayalloc.Capacity) { c.ByteCap = -1 }},
		{"zero duration", func(c *relayalloc.Capacity) { c.DurationSeconds = 0 }},
		{"zero rate", func(c *relayalloc.Capacity) { c.MaxBytesPerSecond = 0 }},
		{"no allocations", func(c *relayalloc.Capacity) { c.MaxAllocations = 0 }},
		{"too many allocations", func(c *relayalloc.Capacity) { c.MaxAllocations = 65 }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newRelayFixture(t)
			f.enrollDevice("node-donor", "Donor Mac")
			rejected := valid
			tc.mutate(&rejected)
			path := "/v1/nodes/node-donor/relay-capacity"
			status, body := f.call(http.MethodPost, path, rejected, f.ownerHeaders(http.MethodPost, path))
			if status != http.StatusBadRequest {
				t.Fatalf("POST %#v status = %d, want 400 (body %s)", rejected, status, body)
			}
			assertErrorBody(t, body, relayCodeInvalidCapacity)
		})
	}
}

func TestRelayAllocationSignsVerifiableGrant(t *testing.T) {
	scenario := newRelayScenario(t)
	capacity := scenario.capacity

	status, body := scenario.call(http.MethodGet, "/v1/relay-key", nil, nil)
	if status != http.StatusOK {
		t.Fatalf("GET /v1/relay-key status = %d, body = %s", status, body)
	}
	var key relayKeyResponse
	if err := json.Unmarshal(body, &key); err != nil {
		t.Fatal(err)
	}
	if key.Algorithm != relayalloc.Algorithm || key.IssuedAt != scenario.clock.Unix() {
		t.Fatalf("relay key = %#v", key)
	}
	// The published key is stable for the process lifetime, so a donor can pin
	// it once and keep verifying.
	_, again := scenario.call(http.MethodGet, "/v1/relay-key", nil, nil)
	if !bytes.Equal(body, again) {
		t.Fatalf("relay key changed between reads: %s then %s", body, again)
	}

	status, body = scenario.allocate(scenario.controller, "node-donor", "lnk_shared", "node-target")
	if status != http.StatusCreated {
		t.Fatalf("allocation status = %d, body = %s", status, body)
	}
	var allocation createAllocationResponse
	if err := json.Unmarshal(body, &allocation); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(allocation.Endpoints, capacity.Endpoints) {
		t.Fatalf("allocation endpoints = %#v, want %#v", allocation.Endpoints, capacity.Endpoints)
	}
	grant := verifyRelayGrant(t, allocation.Grant, key)
	want := relayalloc.Grant{
		Version:           relayalloc.GrantVersion,
		AllocationID:      grant.AllocationID,
		FabricID:          scenario.fabricID,
		LinkID:            "lnk_shared",
		RelayNodeID:       "node-donor",
		RequesterNodeID:   "controller-a",
		TargetNodeID:      "node-target",
		ExpiresAt:         scenario.clock.Add(time.Duration(capacity.DurationSeconds) * time.Second).Unix(),
		ByteCap:           capacity.ByteCap,
		DurationSeconds:   capacity.DurationSeconds,
		MaxBytesPerSecond: capacity.MaxBytesPerSecond,
	}
	if !reflect.DeepEqual(grant, want) {
		t.Fatalf("grant = %#v, want %#v", grant, want)
	}
	// The allocation id is random per allocation, never derived from the link.
	if !strings.HasPrefix(grant.AllocationID, "alr_") || grant.AllocationID == grant.LinkID || strings.Contains(grant.AllocationID, grant.LinkID) {
		t.Fatalf("allocation id %q is not random relative to link %q", grant.AllocationID, grant.LinkID)
	}
}

func TestRelayAllocationRejects(t *testing.T) {
	t.Run("wrong fabric", func(t *testing.T) {
		scenario := newRelayScenario(t)
		status, body := scenario.allocateBody(scenario.controller, "node-donor", createAllocationRequest{
			FabricID: "fab_somewhere-else", LinkID: "lnk_a", TargetNodeID: "node-target",
		})
		if status != http.StatusForbidden {
			t.Fatalf("status = %d, want 403 (body %s)", status, body)
		}
		assertErrorBody(t, body, relayCodeFabricMismatch)
	})

	t.Run("incomplete request", func(t *testing.T) {
		scenario := newRelayScenario(t)
		status, body := scenario.allocateBody(scenario.controller, "node-donor", createAllocationRequest{
			FabricID: scenario.fabricID, LinkID: "lnk_a",
		})
		if status != http.StatusBadRequest {
			t.Fatalf("status = %d, want 400 (body %s)", status, body)
		}
		assertErrorBody(t, body, relayCodeInvalidAllocation)
	})

	t.Run("unknown relay node", func(t *testing.T) {
		scenario := newRelayScenario(t)
		status, body := scenario.allocate(scenario.controller, "node-nobody", "lnk_a", "node-target")
		if status != http.StatusNotFound {
			t.Fatalf("status = %d, want 404 (body %s)", status, body)
		}
		assertErrorBody(t, body, relayCodeNodeNotFound)
	})

	t.Run("unknown target", func(t *testing.T) {
		scenario := newRelayScenario(t)
		status, body := scenario.allocate(scenario.controller, "node-donor", "lnk_a", "node-nobody")
		if status != http.StatusNotFound {
			t.Fatalf("status = %d, want 404 (body %s)", status, body)
		}
		assertErrorBody(t, body, relayCodeTargetNotFound)
	})

	t.Run("missing control grant", func(t *testing.T) {
		scenario := newRelayScenario(t)
		viewer := scenario.enrollController("controller-viewer", []fabric.Grant{
			{ID: "grant-viewer-view", FabricID: scenario.fabricID, ControllerID: "controller-viewer", NodeID: "node-target", Scope: membership.ScopeView},
			{ID: "grant-viewer-control", FabricID: scenario.fabricID, ControllerID: "controller-viewer", NodeID: "node-target", Scope: membership.ScopeControl},
		})
		status, body := scenario.allocate(viewer, "node-donor", "lnk_a", "node-target")
		if status != http.StatusForbidden {
			t.Fatalf("status = %d, want 403 (body %s)", status, body)
		}
		assertErrorBody(t, body, relayCodeControlRequired)
	})

	t.Run("revoked controller", func(t *testing.T) {
		scenario := newRelayScenario(t)
		path := "/v1/fabrics/" + scenario.fabricID + "/controllers/controller-a"
		status, body := scenario.call(http.MethodDelete, path, nil, scenario.ownerHeaders(http.MethodDelete, path))
		if status != http.StatusNoContent {
			t.Fatalf("revoke status = %d, body = %s", status, body)
		}
		status, body = scenario.allocate(scenario.controller, "node-donor", "lnk_a", "node-target")
		if status != http.StatusForbidden {
			t.Fatalf("status after revocation = %d, want 403 (body %s)", status, body)
		}
		assertErrorBody(t, body, "fabric access denied")
	})

	t.Run("non volunteering donor", func(t *testing.T) {
		scenario := newRelayScenario(t)
		// node-target is enrolled and controlled by the caller but never
		// registered itself as a volunteer.
		status, body := scenario.allocate(scenario.controller, "node-target", "lnk_a", "node-donor")
		if status != http.StatusConflict {
			t.Fatalf("status = %d, want 409 (body %s)", status, body)
		}
		assertErrorBody(t, body, relayCodeNotVolunteering)
	})

	t.Run("capacity exhausted", func(t *testing.T) {
		scenario := newRelayScenario(t)
		scenario.volunteer("node-donor", relayalloc.Capacity{
			Enabled:           true,
			Endpoints:         []string{"203.0.113.7:8787"},
			ByteCap:           1 << 30,
			DurationSeconds:   600,
			MaxBytesPerSecond: 1 << 20,
			MaxAllocations:    1,
		})
		if status, body := scenario.allocate(scenario.controller, "node-donor", "lnk_first", "node-target"); status != http.StatusCreated {
			t.Fatalf("first allocation status = %d, body = %s", status, body)
		}
		status, body := scenario.allocate(scenario.controller, "node-donor", "lnk_second", "node-target")
		if status != http.StatusTooManyRequests {
			t.Fatalf("status = %d, want 429 (body %s)", status, body)
		}
		assertErrorBody(t, body, relayCodeCapacityExhausted)
	})

	t.Run("relay surface unavailable", func(t *testing.T) {
		f := newRelayFixtureWith(t, relayFixtureOptions{WithoutAuthority: true})
		f.enrollDevice("node-donor", "Donor Mac")
		path := "/v1/nodes/node-donor/relay-allocations"
		status, body := f.call(http.MethodPost, path, createAllocationRequest{
			FabricID: f.fabricID, LinkID: "lnk_a", TargetNodeID: "node-donor",
		}, f.ownerHeaders(http.MethodPost, path))
		if status != http.StatusServiceUnavailable {
			t.Fatalf("status = %d, want 503 (body %s)", status, body)
		}
		status, body = f.call(http.MethodGet, "/v1/relay-key", nil, nil)
		if status != http.StatusServiceUnavailable {
			t.Fatalf("relay key status = %d, want 503 (body %s)", status, body)
		}
		assertErrorBody(t, body, relayCodeUnavailable)
	})
}

// A link keeps its identity across paths, so two allocations for one link must
// still be distinguishable, and a finished allocation must free its slot
// instead of pinning donor capacity for the process lifetime.
func TestRelayAllocationsDistinguishCallsAndExpire(t *testing.T) {
	scenario := newRelayScenario(t)
	scenario.volunteer("node-donor", relayalloc.Capacity{
		Enabled:           true,
		Endpoints:         []string{"203.0.113.7:8787"},
		ByteCap:           1 << 30,
		DurationSeconds:   60,
		MaxBytesPerSecond: 1 << 20,
		MaxAllocations:    2,
	})
	status, body := scenario.call(http.MethodGet, "/v1/relay-key", nil, nil)
	if status != http.StatusOK {
		t.Fatalf("GET /v1/relay-key status = %d, body = %s", status, body)
	}
	var key relayKeyResponse
	if err := json.Unmarshal(body, &key); err != nil {
		t.Fatal(err)
	}

	first := scenario.mustAllocate(t, "lnk_shared", "node-target")
	second := scenario.mustAllocate(t, "lnk_shared", "node-target")
	firstGrant := verifyRelayGrant(t, first.Grant, key)
	secondGrant := verifyRelayGrant(t, second.Grant, key)
	if firstGrant.AllocationID == secondGrant.AllocationID {
		t.Fatalf("both allocations share id %q", firstGrant.AllocationID)
	}

	status, body = scenario.allocate(scenario.controller, "node-donor", "lnk_third", "node-target")
	if status != http.StatusTooManyRequests {
		t.Fatalf("status = %d, want 429 (body %s)", status, body)
	}
	assertErrorBody(t, body, relayCodeCapacityExhausted)

	scenario.clock = scenario.clock.Add(61 * time.Second)
	expired := scenario.mustAllocate(t, "lnk_third", "node-target")
	grant := verifyRelayGrant(t, expired.Grant, key)
	if want := scenario.clock.Add(60 * time.Second).Unix(); grant.ExpiresAt != want {
		t.Fatalf("replacement grant expiresAt = %d, want %d", grant.ExpiresAt, want)
	}
}

type relayFixture struct {
	t            *testing.T
	store        *fabric.Store
	clock        time.Time
	url          string
	fabricID     string
	ownerPrivate ed25519.PrivateKey
	requests     int
}

func newRelayFixture(t *testing.T) *relayFixture {
	return newRelayFixtureWith(t, relayFixtureOptions{})
}

// relayFixtureOptions builds a relayd that is missing a surface, which is how a
// deployment without the corresponding configuration actually behaves.
type relayFixtureOptions struct {
	// WithoutAuthority omits the allocation signing key.
	WithoutAuthority bool
}

func newRelayFixtureWith(t *testing.T, options relayFixtureOptions) *relayFixture {
	t.Helper()
	f := &relayFixture{t: t, clock: time.Date(2026, 8, 16, 12, 0, 0, 0, time.UTC)}
	store, err := fabric.OpenStore(fabric.StoreConfig{
		Path: t.TempDir() + "/fabric.sqlite",
		Now:  func() time.Time { return f.clock },
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	f.store = store
	var authority *relayalloc.Authority
	if !options.WithoutAuthority {
		authority, err = relayalloc.NewAuthority(relayalloc.Config{Now: func() time.Time { return f.clock }})
		if err != nil {
			t.Fatal(err)
		}
	}
	server, err := NewServer(Config{
		Store:     store,
		Validator: membership.NewValidator(func() time.Time { return f.clock }, time.Minute),
		Authority: authority,
		Now:       func() time.Time { return f.clock },
	})
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	server.Register(mux)
	httpServer := httptest.NewServer(mux)
	t.Cleanup(httpServer.Close)
	f.url = httpServer.URL

	_, ownerPrivate := directoryKey(t)
	f.ownerPrivate = ownerPrivate
	create, err := membership.SignCreateFabric(ownerPrivate, membership.CreateFabricRequest{
		RequestID: "create-relay-fabric",
		IssuedAt:  f.clock.Unix(),
		Nonce:     "create-relay-fabric",
	})
	if err != nil {
		t.Fatal(err)
	}
	var created createFabricResponse
	status, body := f.call(http.MethodPost, "/v1/fabrics", create, nil)
	if status != http.StatusCreated {
		t.Fatalf("creating Fabric status = %d, body = %s", status, body)
	}
	if err := json.Unmarshal(body, &created); err != nil {
		t.Fatal(err)
	}
	f.fabricID = created.Fabric.ID
	return f
}

type relayDevice struct {
	id         string
	private    ed25519.PrivateKey
	controller membership.Certificate
}

type relayController struct {
	id          string
	private     ed25519.PrivateKey
	certificate membership.Certificate
}

type relayScenario struct {
	*relayFixture
	donor      *relayDevice
	target     *relayDevice
	controller *relayController
	capacity   relayalloc.Capacity
}

func newRelayScenario(t *testing.T) *relayScenario {
	t.Helper()
	scenario := &relayScenario{relayFixture: newRelayFixture(t)}
	scenario.donor = scenario.enrollDevice("node-donor", "Donor Mac")
	scenario.target = scenario.enrollDevice("node-target", "Studio")
	scenario.controller = scenario.enrollController("controller-a", []fabric.Grant{
		{ID: "grant-donor-view", FabricID: scenario.fabricID, ControllerID: "controller-a", NodeID: "node-donor", Scope: membership.ScopeView},
		{ID: "grant-donor-control", FabricID: scenario.fabricID, ControllerID: "controller-a", NodeID: "node-donor", Scope: membership.ScopeControl},
		{ID: "grant-target-view", FabricID: scenario.fabricID, ControllerID: "controller-a", NodeID: "node-target", Scope: membership.ScopeView},
		{ID: "grant-target-control", FabricID: scenario.fabricID, ControllerID: "controller-a", NodeID: "node-target", Scope: membership.ScopeControl},
	})
	scenario.capacity = relayalloc.Capacity{
		Enabled:           true,
		Endpoints:         []string{"203.0.113.7:8787"},
		ByteCap:           1 << 30,
		DurationSeconds:   600,
		MaxBytesPerSecond: 1 << 20,
		MaxAllocations:    4,
	}
	scenario.volunteer("node-donor", scenario.capacity)
	return scenario
}

// enrollDevice records a personal Fabric device: the same identity key holds
// the Node certificate and its admin companion Controller certificate, exactly
// as an approved device enrollment produces.
func (f *relayFixture) enrollDevice(deviceID, displayName string) *relayDevice {
	f.t.Helper()
	publicKey, privateKey := directoryKey(f.t)
	encryptionPubkey := deviceID + "-x25519"
	join, err := membership.SignJoinRequest(privateKey, membership.JoinRequest{
		RequestID:          "join-" + deviceID,
		FabricID:           f.fabricID,
		SubjectKind:        membership.SubjectNode,
		SubjectID:          deviceID,
		EncryptionPubkey:   encryptionPubkey,
		DisplayName:        displayName,
		Platform:           "darwin",
		Version:            "1.0.0",
		Capabilities:       []string{"workspace"},
		DeliverySecretHash: directorySecretHash(deviceID + "-delivery-secret"),
		IssuedAt:           f.clock.Unix(),
		ExpiresAt:          f.clock.Add(5 * time.Minute).Unix(),
	})
	if err != nil {
		f.t.Fatal(err)
	}
	if _, err := f.store.CreateJoinRequest(f.t.Context(), join); err != nil {
		f.t.Fatal(err)
	}
	nodeCertificate, err := membership.SignCertificate(f.ownerPrivate, membership.Certificate{
		Version:          1,
		FabricID:         f.fabricID,
		SubjectKind:      membership.SubjectNode,
		SubjectID:        deviceID,
		IdentityPubkey:   encodeDirectoryKey(publicKey),
		EncryptionPubkey: encryptionPubkey,
		Scopes:           []membership.Scope{membership.ScopeControl},
		IssuedAt:         f.clock.Unix(),
		Nonce:            deviceID + "-node-certificate",
	})
	if err != nil {
		f.t.Fatal(err)
	}
	controllerCertificate, err := membership.SignCertificate(f.ownerPrivate, membership.Certificate{
		Version:          1,
		FabricID:         f.fabricID,
		SubjectKind:      membership.SubjectController,
		SubjectID:        deviceID,
		IdentityPubkey:   encodeDirectoryKey(publicKey),
		EncryptionPubkey: encryptionPubkey,
		NodeID:           deviceID,
		Scopes:           []membership.Scope{membership.ScopeAdmin},
		IssuedAt:         f.clock.Unix(),
		Nonce:            deviceID + "-controller-certificate",
	})
	if err != nil {
		f.t.Fatal(err)
	}
	if _, err := f.store.ApproveJoinRequest(f.t.Context(), join.RequestID, nodeCertificate, controllerCertificate); err != nil {
		f.t.Fatal(err)
	}
	return &relayDevice{id: deviceID, private: privateKey, controller: controllerCertificate}
}

func (f *relayFixture) enrollController(controllerID string, grants []fabric.Grant) *relayController {
	f.t.Helper()
	publicKey, privateKey := directoryKey(f.t)
	encryptionPubkey := controllerID + "-x25519"
	join, err := membership.SignJoinRequest(privateKey, membership.JoinRequest{
		RequestID:          "join-" + controllerID,
		FabricID:           f.fabricID,
		SubjectKind:        membership.SubjectController,
		SubjectID:          controllerID,
		EncryptionPubkey:   encryptionPubkey,
		DisplayName:        controllerID,
		Platform:           "ios",
		Version:            "1.0.0",
		Capabilities:       []string{"chat"},
		DeliverySecretHash: directorySecretHash(controllerID + "-delivery-secret"),
		IssuedAt:           f.clock.Unix(),
		ExpiresAt:          f.clock.Add(5 * time.Minute).Unix(),
	})
	if err != nil {
		f.t.Fatal(err)
	}
	if _, err := f.store.CreateJoinRequest(f.t.Context(), join); err != nil {
		f.t.Fatal(err)
	}
	scopes := []membership.Scope{}
	for _, grant := range grants {
		if !membership.HasAnyScope(scopes, grant.Scope) {
			scopes = append(scopes, grant.Scope)
		}
	}
	certificate, err := membership.SignCertificate(f.ownerPrivate, membership.Certificate{
		Version:          1,
		FabricID:         f.fabricID,
		SubjectKind:      membership.SubjectController,
		SubjectID:        controllerID,
		IdentityPubkey:   encodeDirectoryKey(publicKey),
		EncryptionPubkey: encryptionPubkey,
		Scopes:           scopes,
		IssuedAt:         f.clock.Unix(),
		Nonce:            controllerID + "-certificate",
	})
	if err != nil {
		f.t.Fatal(err)
	}
	if err := f.store.ApproveControllerJoinRequest(f.t.Context(), join.RequestID, certificate, grants); err != nil {
		f.t.Fatal(err)
	}
	return &relayController{id: controllerID, private: privateKey, certificate: certificate}
}

func (f *relayFixture) volunteer(nodeID string, capacity relayalloc.Capacity) {
	f.t.Helper()
	path := "/v1/nodes/" + nodeID + "/relay-capacity"
	status, body := f.call(http.MethodPost, path, capacity, f.ownerHeaders(http.MethodPost, path))
	if status != http.StatusOK {
		f.t.Fatalf("volunteering %s status = %d, body = %s", nodeID, status, body)
	}
}

func (f *relayFixture) allocate(controller *relayController, relayNodeID, linkID, targetNodeID string) (int, []byte) {
	f.t.Helper()
	return f.allocateBody(controller, relayNodeID, createAllocationRequest{
		FabricID: f.fabricID, LinkID: linkID, TargetNodeID: targetNodeID,
	})
}

func (f *relayFixture) allocateBody(controller *relayController, relayNodeID string, request createAllocationRequest) (int, []byte) {
	f.t.Helper()
	path := "/v1/nodes/" + relayNodeID + "/relay-allocations"
	headers := f.deviceHeaders(&relayDevice{
		id: controller.id, private: controller.private, controller: controller.certificate,
	}, http.MethodPost, path)
	return f.call(http.MethodPost, path, request, headers)
}

func (s *relayScenario) mustAllocate(t *testing.T, linkID, targetNodeID string) createAllocationResponse {
	t.Helper()
	status, body := s.allocate(s.controller, "node-donor", linkID, targetNodeID)
	if status != http.StatusCreated {
		t.Fatalf("allocation status = %d, body = %s", status, body)
	}
	var allocation createAllocationResponse
	if err := json.Unmarshal(body, &allocation); err != nil {
		t.Fatal(err)
	}
	return allocation
}

// relayState reads one Node out of the directory listing the donor's own admin
// Controller sees, and fails if the record published anything beyond the coarse
// volunteering view.
func (f *relayFixture) relayState(t *testing.T, viewer *relayDevice, nodeID string) fabric.RelayState {
	t.Helper()
	path := "/v1/fabrics/" + f.fabricID + "/nodes"
	status, body := f.call(http.MethodGet, path, nil, f.deviceHeaders(viewer, http.MethodGet, path))
	if status != http.StatusOK {
		t.Fatalf("listing nodes status = %d, body = %s", status, body)
	}
	var response struct {
		Nodes []map[string]json.RawMessage `json:"nodes"`
	}
	if err := json.Unmarshal(body, &response); err != nil {
		t.Fatal(err)
	}
	for _, record := range response.Nodes {
		var id string
		if err := json.Unmarshal(record["nodeId"], &id); err != nil {
			t.Fatal(err)
		}
		if id != nodeID {
			continue
		}
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(record["relay"], &fields); err != nil {
			t.Fatalf("node %s has no relay view: %s", nodeID, record["relay"])
		}
		for name := range fields {
			if name != "enabled" && name != "endpoints" {
				t.Fatalf("node %s relay view exposes %q; caps must stay private", nodeID, name)
			}
		}
		for _, forbidden := range []string{"byteCap", "durationSeconds", "maxBytesPerSecond", "maxAllocations"} {
			if _, exposed := record[forbidden]; exposed {
				t.Fatalf("node %s exposes %q", nodeID, forbidden)
			}
		}
		var relay fabric.RelayState
		if err := json.Unmarshal(record["relay"], &relay); err != nil {
			t.Fatal(err)
		}
		return relay
	}
	t.Fatalf("node %s missing from directory", nodeID)
	return fabric.RelayState{}
}

func (f *relayFixture) ownerHeaders(method, path string) http.Header {
	f.t.Helper()
	f.requests++
	return directoryProofHeaders(f.t, f.ownerPrivate, method, path, f.clock, fmt.Sprintf("owner-%d", f.requests))
}

func (f *relayFixture) deviceHeaders(device *relayDevice, method, path string) http.Header {
	f.t.Helper()
	f.requests++
	headers := directoryProofHeaders(f.t, device.private, method, path, f.clock, fmt.Sprintf("%s-%d", device.id, f.requests))
	headers.Set(certificateHeader, directoryHeaderJSON(f.t, device.controller))
	return headers
}

func (f *relayFixture) call(method, path string, body any, headers http.Header) (int, []byte) {
	f.t.Helper()
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			f.t.Fatal(err)
		}
		reader = bytes.NewReader(raw)
	}
	request, err := http.NewRequest(method, f.url+path, reader)
	if err != nil {
		f.t.Fatal(err)
	}
	request.Header.Set("Content-Type", "application/json")
	for key, values := range headers {
		for _, value := range values {
			request.Header.Add(key, value)
		}
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		f.t.Fatal(err)
	}
	defer response.Body.Close()
	payload, err := io.ReadAll(response.Body)
	if err != nil {
		f.t.Fatal(err)
	}
	return response.StatusCode, payload
}

func decodeCapacity(t *testing.T, body []byte) relayalloc.Capacity {
	t.Helper()
	var capacity relayalloc.Capacity
	if err := json.Unmarshal(body, &capacity); err != nil {
		t.Fatalf("decoding capacity %s: %v", body, err)
	}
	if capacity.Endpoints == nil {
		t.Fatalf("capacity %s has null endpoints", body)
	}
	return capacity
}

func assertErrorBody(t *testing.T, body []byte, code string) {
	t.Helper()
	if !bytes.Contains(body, []byte(code)) {
		t.Fatalf("response %s does not carry stable code %q", body, code)
	}
}

// verifyRelayGrant decodes the contract's base64url(canonical JSON || signature)
// grant value and verifies it the way a donor agent does: the JSON object ends
// where the decoder stops, and the remaining bytes must be the signature over
// those exact bytes.
func verifyRelayGrant(t *testing.T, encoded string, key relayKeyResponse) relayalloc.Grant {
	t.Helper()
	raw, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil {
		t.Fatalf("grant is not unpadded base64url: %v", err)
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	var fields map[string]json.RawMessage
	if err := decoder.Decode(&fields); err != nil {
		t.Fatalf("decoding grant document: %v", err)
	}
	boundary := int(decoder.InputOffset())
	signature := raw[boundary:]
	canonical := raw[:boundary]
	var grant relayalloc.Grant
	if err := json.Unmarshal(canonical, &grant); err != nil {
		t.Fatalf("decoding grant fields: %v", err)
	}
	for _, name := range []string{
		"v", "allocationId", "fabricId", "linkId", "relayNodeId", "requesterNodeId",
		"targetNodeId", "expiresAt", "byteCap", "durationSeconds", "maxBytesPerSecond",
	} {
		if _, present := fields[name]; !present {
			t.Fatalf("grant is missing field %q: %s", name, canonical)
		}
	}
	if len(fields) != 11 {
		t.Fatalf("grant carries %d fields, want 11: %s", len(fields), canonical)
	}
	reencoded, err := membership.MarshalSignedJSON(grant)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(reencoded, canonical) {
		t.Fatalf("grant bytes are not canonical:\n got %s\nwant %s", canonical, reencoded)
	}
	publicKey, err := base64.RawURLEncoding.DecodeString(key.PublicKey)
	if err != nil || len(publicKey) != ed25519.PublicKeySize {
		t.Fatalf("relay key %q is not an Ed25519 public key", key.PublicKey)
	}
	if len(signature) != ed25519.SignatureSize {
		t.Fatalf("grant signature is %d bytes, want %d", len(signature), ed25519.SignatureSize)
	}
	if !ed25519.Verify(ed25519.PublicKey(publicKey), canonical, signature) {
		t.Fatalf("grant signature does not verify against /v1/relay-key")
	}
	return grant
}
