/**
 * Reads the engagement of the people on a record from the FormRec relay, through the FormRec_Relay Named
 * Credential (the shared secret travels in the X-FormRec-Secret header added by its External Credential, never
 * in this code). Lead and Contact use their Email; an Opportunity uses its contact roles; an Account its contacts.
 */
public with sharing class FormRecEngagement {
    private static final Integer MAX_PEOPLE = 5;

    @AuraEnabled(cacheable=true)
    public static String getEngagement(Id recordId) {
        List<Object> people = new List<Object>();
        for (String email : emailsFor(recordId)) {
            HttpRequest req = new HttpRequest();
            req.setEndpoint('callout:FormRec_Relay/apps/salesforce/engagement?email=' + EncodingUtil.urlEncode(email, 'UTF-8'));
            req.setMethod('GET');
            req.setTimeout(10000);
            HttpResponse res = new Http().send(req);
            if (res.getStatusCode() == 200) {
                people.add(JSON.deserializeUntyped(res.getBody()));
            } else if (res.getStatusCode() == 401 || res.getStatusCode() == 503) {
                throw new AuraHandledException('FormREC rejected the shared secret or is not configured.');
            }
        }
        return JSON.serialize(new Map<String, Object>{ 'people' => people });
    }

    @TestVisible
    private static List<String> emailsFor(Id recordId) {
        Set<String> emails = new Set<String>();
        String type = recordId.getSObjectType().getDescribe().getName();
        if (type == 'Lead') {
            for (Lead l : [SELECT Email FROM Lead WHERE Id = :recordId AND Email != null]) emails.add(l.Email.toLowerCase());
        } else if (type == 'Contact') {
            for (Contact c : [SELECT Email FROM Contact WHERE Id = :recordId AND Email != null]) emails.add(c.Email.toLowerCase());
        } else if (type == 'Opportunity') {
            for (OpportunityContactRole r : [SELECT Contact.Email FROM OpportunityContactRole WHERE OpportunityId = :recordId AND Contact.Email != null LIMIT :MAX_PEOPLE]) emails.add(r.Contact.Email.toLowerCase());
        } else if (type == 'Account') {
            for (Contact c : [SELECT Email FROM Contact WHERE AccountId = :recordId AND Email != null ORDER BY LastModifiedDate DESC LIMIT :MAX_PEOPLE]) emails.add(c.Email.toLowerCase());
        }
        return new List<String>(emails);
    }
}
