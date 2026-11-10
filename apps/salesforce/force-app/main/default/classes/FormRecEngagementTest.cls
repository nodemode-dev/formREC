@IsTest
private class FormRecEngagementTest {
    private class Relay implements HttpCalloutMock {
        public HttpResponse respond(HttpRequest req) {
            System.assert(req.getEndpoint().startsWith('callout:FormRec_Relay/apps/salesforce/engagement?email='));
            HttpResponse res = new HttpResponse();
            res.setStatusCode(200);
            res.setBody('{"email":"ana@example.com","views":2,"completionPct":80,"lastViewedAt":null,"recordings":[]}');
            return res;
        }
    }

    @IsTest
    static void leadEmailIsSentToTheRelay() {
        Lead l = new Lead(LastName = 'Ana', Company = 'Example', Email = 'ana@example.com');
        insert l;
        Test.setMock(HttpCalloutMock.class, new Relay());
        Test.startTest();
        String body = FormRecEngagement.getEngagement(l.Id);
        Test.stopTest();
        Map<String, Object> parsed = (Map<String, Object>) JSON.deserializeUntyped(body);
        System.assertEquals(1, ((List<Object>) parsed.get('people')).size());
    }

    @IsTest
    static void recordWithoutEmailMakesNoCallout() {
        Lead l = new Lead(LastName = 'Nobody', Company = 'Example');
        insert l;
        System.assertEquals(0, FormRecEngagement.emailsFor(l.Id).size());
    }
}
