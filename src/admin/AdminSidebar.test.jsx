import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, it, expect } from 'vitest';
import AdminSidebar from './AdminSidebar';

// Draws the sidebar for real: a missing import (a name used only while
// rendering rows) passes the build and the logic tests but blanks the admin.
describe('AdminSidebar', () => {
  it('renders submitted, call-state, cancelled and unfinished cases', () => {
    const base = { created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-02T00:00:00Z', document_types: [], process_steps: [] };
    const applications = [
      { ...base, id: 'a', status: 'in_progress', submitted_at: '2026-12-01T00:00:00Z', registered_business_name: 'ACME LLC' },
      { ...base, id: 'b', status: 'call_state', submitted_at: '2026-12-01T00:00:00Z', registered_business_name: 'CALL ME LLC' },
      { ...base, id: 'c', status: 'cancelled', registered_business_name: 'GONE LLC' },
      { ...base, id: 'd', status: 'not_started', business_name_input: 'Half Done' },
    ];
    const html = renderToString(
      <AdminSidebar applications={applications} selectedId="a" search="" onSearchChange={() => {}} onSelectApplication={() => {}} />
    );
    expect(html).toContain('ACME LLC');
    expect(html).toContain('CALL ME LLC');
  });
});
