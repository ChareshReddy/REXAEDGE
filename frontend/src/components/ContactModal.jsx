import React, { useState } from 'react';
import { Mail, Phone, MapPin } from 'lucide-react';
import { Modal } from './ui/Modal';
import { FieldWrapper } from './ui/FieldWrapper';
import { Input } from './ui/input';
import './ContactModal.css';

const SUPPORT_EMAIL = 'support@nextitpoint.com';

/**
 * Contact RexaEdge support. The app has no inquiry endpoint, so "Send" opens the
 * user's email app with the message filled in instead of pretending to send it.
 */
export default function ContactModal({ isOpen, onClose }) {
  const [form, setForm] = useState({ name: '', email: '', message: '' });

  const update = (key) => (e) => setForm((prev) => ({ ...prev, [key]: e.target.value }));

  const handleSubmit = (e) => {
    e.preventDefault();
    const subject = `RexaEdge inquiry from ${form.name}`;
    const body = `${form.message}\n\n${form.name}\n${form.email}`;
    window.location.href = `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
    onClose?.();
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Contact RexaEdge"
      subtitle="Questions about RexaEdge, SAP modules or IT consulting"
      icon={Mail}
      maxWidth={640}
      footer={
        <>
          <button type="button" className="sap-button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form="rx-contact-form" className="sap-button primary">
            Open email
          </button>
        </>
      }
    >
      <div className="rx-contact">
        <ul className="rx-contact-channels" aria-label="Direct channels">
          <li className="rx-contact-channel">
            <Mail size={16} aria-hidden="true" />
            <div>
              <div className="rx-contact-channel-label">Email</div>
              <a className="rx-contact-channel-value" href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>
            </div>
          </li>
          <li className="rx-contact-channel">
            <Phone size={16} aria-hidden="true" />
            <div>
              <div className="rx-contact-channel-label">Enterprise support</div>
              <div className="rx-contact-channel-value">+91 98765 43210 · 24×7</div>
            </div>
          </li>
          <li className="rx-contact-channel">
            <MapPin size={16} aria-hidden="true" />
            <div>
              <div className="rx-contact-channel-label">Headquarters</div>
              <div className="rx-contact-channel-value">Next IT Point Intellectual Services Pvt. Ltd.</div>
            </div>
          </li>
        </ul>

        <form id="rx-contact-form" className="rx-contact-form" onSubmit={handleSubmit}>
          <FieldWrapper label="Full name" required htmlFor="rx-contact-name">
            <Input id="rx-contact-name" required value={form.name} onChange={update('name')} placeholder="Ex. John Doe" autoComplete="name" />
          </FieldWrapper>
          <FieldWrapper label="Work email" required htmlFor="rx-contact-email">
            <Input id="rx-contact-email" type="email" required value={form.email} onChange={update('email')} placeholder="Ex. j.doe@company.com" autoComplete="email" />
          </FieldWrapper>
          <FieldWrapper label="Message" required htmlFor="rx-contact-message">
            <textarea
              id="rx-contact-message"
              className="rx-contact-textarea"
              required
              rows={4}
              value={form.message}
              onChange={update('message')}
              placeholder="How can RexaEdge help your ERP operations?"
            />
          </FieldWrapper>
        </form>
      </div>
    </Modal>
  );
}
