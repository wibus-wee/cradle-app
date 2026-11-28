package directory

import (
	"errors"
	"net/http"
	"time"

	"github.com/cradle/relayd/internal/fabric"
	"github.com/cradle/relayd/internal/membership"
	"github.com/cradle/relayd/internal/relayalloc"
)

// Stable rejection codes for the relay allocation surface. Clients branch on
// these strings, so they are part of the protocol contract and change only with
// it. Every relay rejection is reported as {"error": "<code>"}.
const (
	relayCodeUnavailable       = "relay_unavailable"
	relayCodeInvalidCapacity   = "relay_capacity_invalid"
	relayCodeNodeNotFound      = "relay_node_not_found"
	relayCodeInvalidAllocation = "relay_allocation_invalid"
	relayCodeFabricMismatch    = "relay_fabric_mismatch"
	relayCodeControlRequired   = "relay_control_grant_required"
	relayCodeTargetNotFound    = "relay_target_not_found"
	relayCodeNotVolunteering   = "relay_node_not_volunteering"
	relayCodeCapacityExhausted = "relay_capacity_exhausted"
)

type relayKeyResponse struct {
	Algorithm string `json:"algorithm"`
	PublicKey string `json:"publicKey"`
	IssuedAt  int64  `json:"issuedAt"`
}

type createAllocationRequest struct {
	FabricID     string `json:"fabricId"`
	LinkID       string `json:"linkId"`
	TargetNodeID string `json:"targetNodeId"`
}

type createAllocationResponse struct {
	Grant     string   `json:"grant"`
	Endpoints []string `json:"endpoints"`
}

// relayKey publishes the process-lifetime allocation signing key. It is
// unauthenticated because it only names a verifier: a donor that cannot verify
// a grant against this key refuses to relay, and the key authorizes nothing
// else.
func (s *Server) relayKey(w http.ResponseWriter, _ *http.Request) {
	if s.authority == nil {
		writeError(w, http.StatusServiceUnavailable, relayCodeUnavailable)
		return
	}
	writeJSON(w, http.StatusOK, relayKeyResponse{
		Algorithm: relayalloc.Algorithm,
		PublicKey: s.authority.PublicKey(),
		IssuedAt:  s.authority.IssuedAt(),
	})
}

// setRelayCapacity is owner-scoped: volunteering is the donor's decision, and
// the Fabric owner is the only principal that speaks for the donor's machine.
func (s *Server) setRelayCapacity(w http.ResponseWriter, r *http.Request) {
	record, ok := s.relayNodeFabric(w, r)
	if !ok {
		return
	}
	if err := s.requireOwner(r, record); err != nil {
		writeMembershipError(w, err)
		return
	}
	var capacity relayalloc.Capacity
	if !decodeJSON(w, r, &capacity) {
		return
	}
	if err := capacity.Validate(); err != nil {
		writeError(w, http.StatusBadRequest, relayCodeInvalidCapacity)
		return
	}
	if capacity.Endpoints == nil {
		capacity.Endpoints = []string{}
	}
	if err := s.store.SetRelayCapacity(r.Context(), record.ID, r.PathValue("nodeId"), capacity); err != nil {
		writeRelayStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, capacity)
}

func (s *Server) readRelayCapacity(w http.ResponseWriter, r *http.Request) {
	record, ok := s.relayNodeFabric(w, r)
	if !ok {
		return
	}
	if err := s.requireOwner(r, record); err != nil {
		writeMembershipError(w, err)
		return
	}
	capacity, err := s.store.GetRelayCapacity(r.Context(), record.ID, r.PathValue("nodeId"))
	if err != nil {
		writeRelayStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, capacity)
}

func (s *Server) disableRelayCapacity(w http.ResponseWriter, r *http.Request) {
	record, ok := s.relayNodeFabric(w, r)
	if !ok {
		return
	}
	if err := s.requireOwner(r, record); err != nil {
		writeMembershipError(w, err)
		return
	}
	if err := s.store.DisableRelayCapacity(r.Context(), record.ID, r.PathValue("nodeId")); err != nil {
		writeRelayStoreError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// createRelayAllocation mints one signed grant on a volunteer. Every check here
// answers a different question: who the caller is, what it may do on the donor,
// whether the target is reachable in the same Fabric, whether the donor still
// volunteers, and whether it has room for one more allocation.
func (s *Server) createRelayAllocation(w http.ResponseWriter, r *http.Request) {
	if s.authority == nil {
		writeError(w, http.StatusServiceUnavailable, relayCodeUnavailable)
		return
	}
	relayNodeID := r.PathValue("relayNodeId")
	record, err := s.store.GetFabricForNode(r.Context(), relayNodeID)
	if err != nil {
		writeRelayStoreError(w, err)
		return
	}
	controller, err := s.requireController(r, record.ID)
	if err != nil {
		writeMembershipError(w, err)
		return
	}
	var request createAllocationRequest
	if !decodeJSON(w, r, &request) {
		return
	}
	if request.FabricID == "" || request.LinkID == "" || request.TargetNodeID == "" {
		writeError(w, http.StatusBadRequest, relayCodeInvalidAllocation)
		return
	}
	if request.FabricID != record.ID {
		writeError(w, http.StatusForbidden, relayCodeFabricMismatch)
		return
	}
	if !membership.HasAnyScope(controller.Scopes, membership.ScopeControl, membership.ScopeAdmin) {
		writeError(w, http.StatusForbidden, relayCodeControlRequired)
		return
	}
	granted, err := s.store.HasActiveGrant(r.Context(), record.ID, controller.SubjectID, relayNodeID, membership.ScopeControl, membership.ScopeAdmin)
	if err != nil {
		writeRelayStoreError(w, err)
		return
	}
	if !granted {
		writeError(w, http.StatusForbidden, relayCodeControlRequired)
		return
	}
	if _, err := s.store.GetNode(r.Context(), record.ID, request.TargetNodeID); err != nil {
		if errors.Is(err, fabric.ErrFabricNotFound) {
			writeError(w, http.StatusNotFound, relayCodeTargetNotFound)
			return
		}
		writeRelayStoreError(w, err)
		return
	}
	capacity, err := s.store.GetRelayCapacity(r.Context(), record.ID, relayNodeID)
	if err != nil {
		writeRelayStoreError(w, err)
		return
	}
	if !capacity.Enabled || len(capacity.Endpoints) == 0 {
		writeError(w, http.StatusConflict, relayCodeNotVolunteering)
		return
	}
	allocationID, err := relayalloc.NewAllocationID()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not mint relay allocation")
		return
	}
	grant := relayalloc.Grant{
		Version:           relayalloc.GrantVersion,
		AllocationID:      allocationID,
		FabricID:          record.ID,
		LinkID:            request.LinkID,
		RelayNodeID:       relayNodeID,
		RequesterNodeID:   controller.SubjectID,
		TargetNodeID:      request.TargetNodeID,
		ExpiresAt:         s.now().Add(time.Duration(capacity.DurationSeconds) * time.Second).Unix(),
		ByteCap:           capacity.ByteCap,
		DurationSeconds:   capacity.DurationSeconds,
		MaxBytesPerSecond: capacity.MaxBytesPerSecond,
	}
	// Reserving the slot before signing keeps the donor's allocation bound
	// authoritative: a rejected reservation never produces a usable grant.
	if err := s.allocations.Reserve(grant, capacity.MaxAllocations); err != nil {
		if errors.Is(err, relayalloc.ErrCapacityExhausted) {
			writeError(w, http.StatusTooManyRequests, relayCodeCapacityExhausted)
			return
		}
		writeError(w, http.StatusInternalServerError, "could not mint relay allocation")
		return
	}
	signed, err := s.authority.Sign(grant)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not sign relay allocation")
		return
	}
	writeJSON(w, http.StatusCreated, createAllocationResponse{Grant: signed, Endpoints: capacity.Endpoints})
}

// relayNodeFabric resolves the Fabric that owns the addressed Node. Both
// capacity endpoints are owner-scoped through the Node, never through a body
// field a caller could point elsewhere.
func (s *Server) relayNodeFabric(w http.ResponseWriter, r *http.Request) (fabric.Fabric, bool) {
	record, err := s.store.GetFabricForNode(r.Context(), r.PathValue("nodeId"))
	if err != nil {
		writeRelayStoreError(w, err)
		return fabric.Fabric{}, false
	}
	return record, true
}

// writeRelayStoreError reports an unknown Node with this surface's stable code
// instead of the directory's generic not-found message.
func writeRelayStoreError(w http.ResponseWriter, err error) {
	if errors.Is(err, fabric.ErrFabricNotFound) {
		writeError(w, http.StatusNotFound, relayCodeNodeNotFound)
		return
	}
	writeStoreError(w, err)
}
